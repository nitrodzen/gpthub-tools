import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cancelJob, createJob, fetchResult, getJob } from './api'
import { newQueue, runQueue, type Queue } from './batches'

const request = vi.fn<typeof fetch>()
const capability = { jobId: 'job-1', token: 'test-token', expiresAt: '2099-01-01T00:00:00Z' }

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', request.mockReset())
  localStorage.clear()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.clear()
})

it('recovers a queued part after a connection loss and an interrupted download with only one POST', async () => {
  request.mockResolvedValueOnce(Response.json({ retryAfterSeconds: 0 }))
    .mockResolvedValueOnce(Response.json(capability))
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(Response.json({ status: 'succeeded', resultName: 'part.txt' }))
    .mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('interrupted')) },
    })))
    .mockResolvedValueOnce(new Response('done'))
  let state: Queue = newQueue('ocr', {}, [[new File(['test'], 'input.png')]])
  const task = runQueue(state, new AbortController().signal, next => { state = next })
  await vi.runAllTimersAsync()
  await task
  expect(state.phase).toBe('done')
  expect(state.parts[0].result?.blob.size).toBe(4)
  expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  expect(request.mock.calls.slice(2).map(([url]) => url)).toEqual([
    '/api/jobs/job-1', '/api/jobs/job-1', '/api/jobs/job-1', '/api/jobs/job-1/download', '/api/jobs/job-1/download',
  ])
})

it.each([[403, 'FORBIDDEN'], [404, 'JOB_NOT_FOUND'], [429, 'RATE_LIMITED']] as const)(
  'preserves HTTP %i without replaying it', async (status, code) => {
    request.mockResolvedValueOnce(Response.json({ error: { code } }, { status }))
    await expect(getJob(capability)).rejects.toMatchObject({ code })
    expect(request).toHaveBeenCalledTimes(1)
  },
)

it('does not retry before an explicit server delay', async () => {
  request.mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '60' } }))
  await expect(getJob(capability)).rejects.toThrow('HTTP 503')
  expect(request).toHaveBeenCalledTimes(1)
})

it('bounds retries and leaves the original submission untouched', async () => {
  request.mockRejectedValue(new TypeError('offline'))
  const result = expect(fetchResult(capability)).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
  await vi.advanceTimersByTimeAsync(1999)
  expect(request).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  await result
  expect(request).toHaveBeenCalledTimes(3)
  await expect(createJob('ocr', [], {})).rejects.toThrow('offline')
  await expect(cancelJob(capability)).rejects.toThrow('offline')
  expect(request).toHaveBeenCalledTimes(5)
})

it('stops backoff immediately when the caller detaches', async () => {
  const controller = new AbortController()
  request.mockRejectedValue(new TypeError('offline'))
  const result = getJob(capability, controller.signal)
  await vi.advanceTimersByTimeAsync(100)
  controller.abort('detach')
  await expect(result).rejects.toBe('detach')
  expect(request).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('replaces a stalled status request and lets a slow download finish', async () => {
  request.mockImplementationOnce((_, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
  })).mockResolvedValueOnce(Response.json({ status: 'succeeded' }))
  const job = getJob(capability)
  await vi.advanceTimersByTimeAsync(15500)
  await expect(job).resolves.toMatchObject({ status: 'succeeded' })
  const response = new Response('done')
  const blob = vi.spyOn(response, 'blob').mockImplementation(() => new Promise(resolve => {
    setTimeout(() => resolve(new Blob(['done'])), 60000)
  }))
  request.mockResolvedValueOnce(response)
  const download = fetchResult(capability)
  await vi.advanceTimersByTimeAsync(60000)
  await expect(download).resolves.toMatchObject({ size: 4 })
  expect(blob).toHaveBeenCalledTimes(1)
  expect(request.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(false)
})
