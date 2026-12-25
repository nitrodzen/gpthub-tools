import { forget, recordStatus, remember, type Receipt } from './resultHistory'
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
  receipt?: Receipt
  job?: Job
  result?: Output
  error?: { code?: string; message: string }
}
export type Queue = {
  group: string
  created: number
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
  return { group: crypto.randomUUID(), created: Date.now(), operation, options, parts, current: 0, phase: 'upload' }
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
  onWait: (resumeAt?: number) => void, previous?: JobCapability,
): Promise<JobCapability | undefined> {
  const size = files.reduce((total, file) => total + file.size, 0)
  while (!signal.aborted) {
    let wait = 0
    try {
      wait = await batchWait(operation, files.length, size)
      if (signal.aborted) return
      if (!wait) {
        onWait()
        return previous ? await createJob(operation, files, options, previous) : await createJob(operation, files, options)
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

export function canLeave(queue: Queue) {
  return queue.parts.every(part => !!part.receipt)
}

// Upload in order, then observe the server-side chain. The server will finish
// all accepted parts even when no browser is polling their status.
export async function runQueue(initial: Queue, signal: AbortSignal, publish: (queue: Queue) => void) {
  const parts = initial.parts.map(part => ({ ...part }))
  const { operation, options, group, created } = initial
  const total = parts.reduce((n, part) => n + part.files.length, 0)
  let current = 0
  function report(phase: Queue['phase'], resumeAt?: number) {
    publish({ group, created, operation, options, current, phase, resumeAt, parts: parts.map(part => ({ ...part })) })
  }
  let previous: JobCapability | undefined
  for (const [index, part] of parts.entries()) {
    if (signal.aborted) break
    current = index
    if (part.result) continue
    part.error = undefined
    if (part.capability) {
      previous = part.capability
      continue
    }
    if (operation === 'pdf-merge' && part.files.length === 1 && part.files[0].name.toLowerCase().endsWith('.pdf')) {
      part.result = { blob: part.files[0], name: 'document.pdf' }
      continue
    }
    try {
      report('upload')
      part.capability = await submitWhenReady(operation, part.files, options, signal,
        resumeAt => report(resumeAt ? 'wait' : 'upload', resumeAt), previous)
      if (!part.capability) break
      previous = part.capability
      const item = { group, created, operation, first: part.first, count: part.files.length, total, capability: previous }
      part.receipt = remember(item) ? item : undefined
      report('upload')
    } catch (caught) {
      const problem = caught as Error & { code?: string }
      part.error = { code: problem.code, message: problem.message }
      if (!problem.code) break
    }
  }

  for (const [index, part] of parts.entries()) {
    if (signal.aborted) break
    current = index
    const capability = part.capability
    if (!capability || part.result) continue
    try {
      if (part.job?.status !== 'succeeded') {
        part.job = undefined
        report('process')
      }
      while (!signal.aborted && part.job?.status !== 'succeeded') {
        const job = await getJob(capability, signal)
        part.job = job
        if (part.receipt) recordStatus(part.receipt, job)
        if (job.status === 'failed' || job.status === 'cancelled') {
          part.capability = undefined
          part.error = job.error || { message: job.status }
          break
        }
        if (job.status !== 'succeeded') {
          report('process')
          await delay(1200, signal)
        }
      }
      if (!signal.aborted && part.job?.status === 'succeeded') {
        report('download')
        const blob = await fetchResult(capability, signal)
        part.result = { blob, name: part.job.resultName || 'result' }
        part.capability = undefined
      }
    } catch (caught) {
      if (signal.aborted) break
      const problem = caught as Error & { code?: string }
      part.error = { code: problem.code, message: problem.message }
      if (problem.code === 'JOB_NOT_FOUND') {
        if (part.receipt) forget(part.receipt)
        part.receipt = undefined
        part.capability = undefined
        part.job = undefined
      } else break
    }
  }
  if (signal.aborted) {
    if (signal.reason === 'detach') return
    // Stop the tail first so cancelling one part cannot release its successor.
    for (const part of [...parts].reverse()) {
      if (!part.capability) continue
      try {
        const job = await getJob(part.capability)
        if (job.status === 'succeeded') {
          part.job = job
          continue
        }
        await cancelJob(part.capability)
        if (part.receipt) forget(part.receipt)
        part.capability = undefined
        part.receipt = undefined
        part.job = undefined
      } catch {
        part.error = { code: 'CANCEL_FAILED', message: 'Cancellation failed' }
      }
    }
    report('stopped')
    return
  }
  report(parts.every(part => part.result) ? 'done' : 'failed')
}
