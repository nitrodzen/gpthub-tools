export type Operation =
  | 'upscale'
  | 'upscale-preview'
  | 'image-enhance'
  | 'image-pipeline'
  | 'ocr'
  | 'remove-background'
  | 'image-convert'
  | 'document-convert'
  | 'word-to-excel'
  | 'excel-to-word'
  | 'pdf-merge'
  | 'pdf-split'
  | 'images-to-pdf'
  | 'pdf-to-images'

export type Job = {
  jobId: string
  operation: Operation
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  queuePosition?: number | null
  waitingForPrevious?: boolean | null
  progress: number
  total: number
  createdAt: string
  expiresAt: string
  resultName?: string
  resultType?: string
  warnings?: Array<{
    code: string
    message: string
    details?: Record<string, unknown>
  }>
  error?: { code: string; message: string; details?: { pdfIndex?: number; pageCount?: number } }
}

export type JobCapability = { jobId: string; token: string; expiresAt: string }

async function parseError(response: Response) {
  const payload = await response.json().catch(() => null)
  const error = new Error(payload?.error?.message || `HTTP ${response.status}`) as Error & { code?: string; retryAfterSeconds?: number }
  error.code = payload?.error?.code
  error.retryAfterSeconds = payload?.error?.details?.retryAfterSeconds
  return error
}

export async function createJob(operation: Operation, files: File[], options: Record<string, unknown>, previous?: JobCapability) {
  const body = new FormData()
  files.forEach((file) => body.append('files', file, file.name))
  body.append('options', JSON.stringify(options))
  if (previous) {
    body.append('previous_id', previous.jobId)
    body.append('previous_token', previous.token)
  }
  const response = await fetch(`/api/jobs/${operation}`, { method: 'POST', body })
  if (!response.ok) throw await parseError(response)
  return (await response.json()) as JobCapability
}

const RETRY_DELAYS = [500, 1500]
const TEMPORARY_STATUS = new Set([408, 500, 502, 503, 504])

function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    if (signal?.aborted) finish()
    else signal?.addEventListener('abort', finish)
  })
}

// Retry only reads of an accepted job. Replaying a POST after a lost
// acknowledgement could submit the same files twice.
async function readJob<T>(
  capability: JobCapability, path: '' | '/download', read: (response: Response) => Promise<T>, signal?: AbortSignal,
) {
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw signal.reason
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort)
    const timeout = setTimeout(abort, 15000)
    let response: Response | undefined
    try {
      response = await fetch(`/api/jobs/${capability.jobId}${path}`, {
        headers: { 'X-Capability-Token': capability.token },
        signal: controller.signal,
        cache: 'no-store',
      })
      if (!response.ok) throw await parseError(response)
      // Allow large files to keep streaming on slow connections.
      if (path === '/download') clearTimeout(timeout)
      return await read(response)
    } catch (caught) {
      if (signal?.aborted) throw signal.reason
      const temporary = response && !response.ok
        ? TEMPORARY_STATUS.has(response.status) && !response.headers.has('Retry-After')
        : controller.signal.aborted || caught instanceof TypeError
      if (!temporary) throw caught
      if (attempt === RETRY_DELAYS.length) {
        if ((caught as { code?: unknown }).code && !controller.signal.aborted) throw caught
        throw Object.assign(new Error('Connection interrupted', { cause: caught }), { code: 'NETWORK_ERROR' })
      }
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', abort)
    }
    await pause(RETRY_DELAYS[attempt], signal)
  }
}

export function getJob(capability: JobCapability, signal?: AbortSignal) {
  return readJob(capability, '', response => response.json() as Promise<Job>, signal)
}

export function fetchResult(capability: JobCapability, signal?: AbortSignal) {
  return readJob(capability, '/download', response => response.blob(), signal)
}

export async function cancelJob(capability: JobCapability) {
  const response = await fetch(`/api/jobs/${capability.jobId}`, {
    method: 'DELETE',
    headers: { 'X-Capability-Token': capability.token },
  })
  if (!response.ok) throw await parseError(response)
}

export async function batchWait(operation: Operation, units: number, size: number) {
  const response = await fetch(`/api/batch-wait/${operation}?units=${units}&size=${size}`, { cache: 'no-store' })
  if (!response.ok) throw await parseError(response)
  return (await response.json() as { retryAfterSeconds: number }).retryAfterSeconds
}
