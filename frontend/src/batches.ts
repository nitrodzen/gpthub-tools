import { batchWait, cancelJob, createJob, fetchResult, getJob, type Job, type JobCapability, type Operation } from './api'

const BATCH_SIZE = 20
// Leave room for multipart headers below the gateway's 250 MiB request limit.
const BATCH_BYTES = 249 * 1024 * 1024

export function splitBatches(files: File[]) {
  const batches: File[][] = []
  let bytes = 0
  for (const file of files) {
    if (!batches.length || batches[batches.length - 1].length === BATCH_SIZE || bytes + file.size > BATCH_BYTES) {
      batches.push([])
      bytes = 0
    }
    batches[batches.length - 1].push(file)
    bytes += file.size
  }
  return batches
}

export type Output = { blob: Blob; name: string }
type Part = {
  files: File[]
  first: number
  capability?: JobCapability
  job?: Job
  result?: Output
  error?: { code?: string; message: string }
}
export type Queue = {
  operation: Operation
  options: Record<string, unknown>
  parts: Part[]
  current: number
  phase: 'upload' | 'process' | 'download' | 'wait' | 'done' | 'stopped' | 'failed'
  resumeAt?: number
}

export function newQueue(operation: Operation, options: Queue['options'], batches: File[][]): Queue {
  if (operation === 'pdf-merge') {
    // Merging requires at least two inputs. Prefer 19 + 2 over 20 + 1.
    batches = batches.map(batch => [...batch])
    const last = batches[batches.length - 1]
    const previous = batches[batches.length - 2]
    if (last.length === 1 && previous?.length > 2) last.unshift(previous.pop()!)
  }
  let first = 1
  const parts = batches.map(files => {
    const part = { files, first }
    first += files.length
    return part
  })
  return { operation, options, parts, current: 0, phase: 'upload' }
}

export function running(queue?: Queue) {
  return !!queue && !['done', 'stopped', 'failed'].includes(queue.phase)
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    if (signal.aborted) finish()
    else signal.addEventListener('abort', finish)
  })
}

// A wait probe does not allocate a slot. If another client takes the last
// one before the POST, only explicit pre-acceptance refusals are safe to retry.
export async function submitWhenReady(
  operation: Operation, files: File[], options: Queue['options'], signal: AbortSignal,
  onWait: (resumeAt?: number) => void,
): Promise<JobCapability | undefined> {
  const size = files.reduce((total, file) => total + file.size, 0)
  while (!signal.aborted) {
    let wait = 0
    try {
      wait = await batchWait(operation, files.length, size)
      if (signal.aborted) return
      if (!wait) {
        onWait()
        return await createJob(operation, files, options)
      }
    } catch (caught) {
      const error = caught as { code?: string; retryAfterSeconds?: number }
      if (error.code !== 'RATE_LIMITED' && error.code !== 'ACTIVE_JOB_EXISTS') throw caught
      wait = error.retryAfterSeconds || 5
    }
    const ms = Math.max(1, wait) * 1000
    onWait(Date.now() + ms)
    await delay(ms, signal)
  }
}

// Keep capabilities until a result is fetched, so retrying a failed download
// or status check never resubmits an accepted conversion.
export async function runQueue(initial: Queue, signal: AbortSignal, publish: (queue: Queue) => void) {
  const parts = initial.parts.map(part => ({ ...part }))
  const { operation, options } = initial
  let current = 0
  function report(phase: Queue['phase'], resumeAt?: number) {
    publish({ operation, options, current, phase, resumeAt, parts: parts.map(part => ({ ...part })) })
  }
  for (; current < parts.length; current++) {
    const part = parts[current]
    if (part.result) continue
    // A size-limited batch can contain a lone PDF. It is already a PDF.
    if (operation === 'pdf-merge' && part.files.length === 1 && part.files[0].name.toLowerCase().endsWith('.pdf')) {
      part.result = { blob: part.files[0], name: 'document.pdf' }
      continue
    }
    part.error = undefined
    try {
      if (!part.capability) {
        report('upload')
        part.capability = await submitWhenReady(operation, part.files, options, signal,
          resumeAt => report(resumeAt ? 'wait' : 'upload', resumeAt))
      }
      const capability = part.capability
      if (capability) {
        while (!signal.aborted && part.job?.status !== 'succeeded') {
          report('process')
          const job = await getJob(capability)
          part.job = job
          if (job.status === 'failed' || job.status === 'cancelled') {
            part.capability = undefined
            part.error = job.error || { message: job.status }
            break
          }
          if (job.status !== 'succeeded') await delay(1200, signal)
        }
        if (!signal.aborted && part.job?.status === 'succeeded') {
          report('download')
          const blob = await fetchResult(capability)
          part.result = { blob, name: part.job.resultName || 'result' }
          part.capability = undefined
        }
      }
    } catch (caught) {
      const problem = caught as Error & { code?: string }
      part.error = { code: problem.code, message: problem.message }
      if (problem.code === 'JOB_NOT_FOUND') {
        part.capability = undefined
        part.job = undefined
      }
      // Never advance while a server job could still be active.
      if (!signal.aborted && (part.capability || !problem.code || problem.code === 'ACTIVE_JOB_EXISTS')) {
        report('failed')
        return
      }
    }
    if (signal.aborted) {
      if (part.capability) {
        try {
          await cancelJob(part.capability)
          part.capability = undefined
          part.job = undefined
        } catch {
          part.error = { code: 'CANCEL_FAILED', message: 'Cancellation failed' }
        }
      }
      report('stopped')
      return
    }
  }
  current = parts.length - 1
  report(parts.every(part => part.result) ? 'done' : 'failed')
}
