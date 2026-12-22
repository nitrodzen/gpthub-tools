import { beforeEach, expect, it, vi } from 'vitest'
import { forget, receipts, recordStatus, remember, type Receipt } from './resultHistory'
import { canLeave, newQueue, runQueue, type Queue } from './batches'
import type { Job } from './api'

const api = vi.hoisted(() => ({
  batchWait: vi.fn(), createJob: vi.fn(), getJob: vi.fn(), fetchResult: vi.fn(), cancelJob: vi.fn(),
}))
vi.mock('./api', () => api)

const item = (id: string): Receipt => ({
  group: id, operation: 'ocr', created: Date.now(), first: 1, total: 1, count: 1,
  capability: { jobId: id, token: 'test-token', expiresAt: new Date(Date.now() + 7200000).toISOString() },
})

beforeEach(() => {
  localStorage.clear()
  vi.resetAllMocks()
})

it('remembers multiple submissions per tool, pruning only expired results', () => {
  const first = item('one')
  remember(first)
  remember(item('two'))
  expect(receipts()).toHaveLength(2)
  recordStatus(first, { status: 'succeeded', expiresAt: new Date(0).toISOString() } as Job)
  expect(receipts().map(record => record.group)).toEqual(['two'])
})

it('leaves a replacement intact when another tab receives a stale response', () => {
  const old = item('first')
  remember(old)
  remember({ ...item('second'), group: 'first' })
  forget(old)
  expect(receipts()[0].capability.jobId).toBe('second')
})

it('keeps accepted parts on detach and never persists raw files or their names', async () => {
  const controller = new AbortController()
  api.batchWait.mockResolvedValue(0)
  api.createJob.mockResolvedValueOnce(item('a').capability).mockResolvedValueOnce(item('b').capability)
  const file = new File(['secret contents'], 'original-private.pdf')
  const plan = newQueue('ocr', { language: 'eng' }, [[file], [file]])
  let snapshot: Queue = plan
  await runQueue(plan, controller.signal, state => {
    snapshot = state
    if (canLeave(state)) controller.abort('detach')
  })
  expect(canLeave(snapshot)).toBe(true)
  expect(api.cancelJob).not.toHaveBeenCalled()
  expect(api.getJob).not.toHaveBeenCalled()
  expect(receipts().map(record => record.capability.jobId)).toEqual(['a', 'b'])
  expect(JSON.stringify(localStorage)).not.toMatch(/original-private|secret contents/)
})

it('keeps the tab warning if the browser blocks storage', () => {
  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
  try { expect(remember(item('test'))).toBe(false) } finally { spy.mockRestore() }
})

it('restores a submission after the queue deadline, then uses the actual result deadline', () => {
  vi.useFakeTimers()
  try {
    const start = Date.now()
    const first = item('closed')
    remember(first)
    const running = { status: 'running', expiresAt: first.capability.expiresAt } as Job
    recordStatus(first, running)
    vi.setSystemTime(start + 3 * 3600000)
    expect(receipts()).toHaveLength(1)
    const deadline = start + 24 * 3600000 + 5000
    recordStatus(first, { status: 'succeeded', expiresAt: new Date(deadline).toISOString() } as Job)
    recordStatus(first, running)
    vi.setSystemTime(deadline - 1)
    expect(receipts()).toHaveLength(1)
    vi.setSystemTime(deadline)
    expect(receipts()).toHaveLength(0)
  } finally { vi.useRealTimers() }
})

it('eventually drops an unconfirmed submission even without a server response', () => {
  const part = item('lost')
  part.capability.expiresAt = new Date(Date.now() - 25 * 3600000).toISOString()
  remember(part)
  expect(receipts()).toHaveLength(0)
})
