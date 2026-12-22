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

export async function getJob(capability: JobCapability) {
  const response = await fetch(`/api/jobs/${capability.jobId}`, {
    headers: { 'X-Capability-Token': capability.token },
  })
  if (!response.ok) throw await parseError(response)
  return (await response.json()) as Job
}

export async function fetchResult(capability: JobCapability) {
  const response = await fetch(`/api/jobs/${capability.jobId}/download`, {
    headers: { 'X-Capability-Token': capability.token },
  })
  if (!response.ok) throw await parseError(response)
  return response.blob()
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
