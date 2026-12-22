import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PDFDocument } from 'pdf-lib'
import { unzipSync, zipSync } from 'fflate'
import { newQueue, runQueue, splitBatches, type Queue } from './batches'
import { combine } from './combine'

const api = vi.hoisted(() => ({
  batchWait: vi.fn(), createJob: vi.fn(), getJob: vi.fn(), fetchResult: vi.fn(), cancelJob: vi.fn(),
}))
vi.mock('./api', () => api)
const files = Array.from({ length: 41 }, (_, i) => new File(['test'], i + '.pdf'))
const batch = () => newQueue('pdf-to-images', { dpi: 300 }, splitBatches(files))
let state: Queue
const publish = (next: Queue) => { state = next }
let controller: AbortController
beforeEach(() => {
  vi.resetAllMocks()
  controller = new AbortController()
  api.batchWait.mockResolvedValue(0)
  api.createJob.mockResolvedValue({ jobId: 'id' })
  api.getJob.mockResolvedValue({ status: 'succeeded', resultName: 'part.zip' })
  api.fetchResult.mockResolvedValue(new Blob())
})
afterEach(() => { vi.useRealTimers() })

it('keeps order at file, size, and merge boundaries', () => {
  expect(splitBatches(files).map(b => b.length)).toEqual([20, 20, 1])
  const plan = newQueue('pdf-merge', {}, splitBatches(files))
  expect(plan.parts.map(p => p.files.length)).toEqual([20, 19, 2])
  expect(plan.parts.flatMap(p => p.files)).toEqual(files)
  const large = { size: 90 * 1024 * 1024 } as File
  expect(splitBatches([large, large, large]).map(b => b.length)).toEqual([2, 1])
})

it.each(['RATE_LIMITED', 'ACTIVE_JOB_EXISTS'])('waits and retries %s without skipping a part', async code => {
  vi.useFakeTimers()
  api.batchWait.mockResolvedValueOnce(45)
  api.createJob.mockRejectedValueOnce({ code, retryAfterSeconds: 30 })
  const run = runQueue(batch(), controller.signal, publish)
  await vi.advanceTimersByTimeAsync(44000)
  expect(state.phase).toBe('wait')
  expect(api.createJob).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1000)
  expect(api.createJob).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(30000)
  await run
  expect(state.phase).toBe('done')
  expect(api.createJob.mock.calls.map(args => args[1].length)).toEqual([20, 20, 20, 1])
})

it('stops during a rate wait without uploading more', async () => {
  api.batchWait.mockResolvedValueOnce(0).mockResolvedValueOnce(3600)
  await runQueue(batch(), controller.signal, next => {
    publish(next)
    if (next.phase === 'wait') controller.abort()
  })
  expect(state.phase).toBe('stopped')
  expect(state.parts[0].capability).toBeDefined()
  expect(api.createJob).toHaveBeenCalledTimes(1)
  await runQueue(state, new AbortController().signal, publish)
  expect(api.createJob).toHaveBeenCalledTimes(3)
})

it('cancels accepted parts when stopped explicitly', async () => {
  api.getJob.mockResolvedValue({ status: 'queued' })
  api.getJob.mockImplementationOnce(async () => {
    controller.abort()
    return { status: 'running' }
  })
  await runQueue(batch(), controller.signal, publish)
  expect(api.cancelJob).toHaveBeenCalledTimes(3)
  expect(api.createJob).toHaveBeenCalledTimes(3)
  expect(state.phase).toBe('stopped')
})

it('resumes a failed download without converting the same inputs twice', async () => {
  api.fetchResult.mockRejectedValueOnce(new Error('offline'))
  await runQueue(batch(), controller.signal, publish)
  expect(state.phase).toBe('failed')
  await runQueue(state, controller.signal, publish)
  expect(state.phase).toBe('done')
  expect(api.createJob).toHaveBeenCalledTimes(3)
  expect(api.fetchResult).toHaveBeenCalledTimes(4)
})

it('keeps successful parts when a worker rejects one batch', async () => {
  api.getJob.mockResolvedValueOnce({ status: 'failed', error: { code: 'INVALID_FILE', message: 'invalid' } })
  await runQueue(batch(), controller.signal, publish)
  expect(state.parts.map(p => !!p.result)).toEqual([false, true, true])
  await runQueue(state, controller.signal, publish)
  expect(api.createJob.mock.calls.map(args => args[1].length)).toEqual([20, 20, 1, 20])
  expect(state.phase).toBe('done')
})

it('keeps identical names from separate ZIPs and a single last file', async () => {
  const blob = new Blob([new Uint8Array(zipSync({ 'item.png': new Uint8Array([19]) }))])
  const part = { name: 'result.zip', blob }
  const output = await combine([part, part, { name: 'item.png', blob: new Blob(['x']) }], false)
  const entries = unzipSync(new Uint8Array(await output.blob.arrayBuffer()))
  expect(Object.keys(entries)).toEqual(['part-001/item.png', 'part-002/item.png', 'part-003/item.png'])
  expect(entries['part-002/item.png'][0]).toBe(19)
})

it('joins PDF batches into one document in order', async () => {
  const outputs = []
  for (const width of [144, 216]) {
    const pdf = await PDFDocument.create()
    pdf.addPage([width, 72])
    outputs.push({ name: 'images.pdf', blob: new Blob([new Uint8Array(await pdf.save())]) })
  }
  const out = await combine(outputs, true)
  const combined = await PDFDocument.load(await out.blob.arrayBuffer())
  expect(combined.getPages().map(page => page.getWidth())).toEqual([144, 216])
})
