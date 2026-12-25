import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'
import { Results } from './Results'
import { ModelExplorer } from './ImageLab'
import { queueLabel } from './i18n'
import { remember } from './resultHistory'
import type { Job } from './api'

const api = vi.hoisted(() => ({
  createJob: vi.fn(), getJob: vi.fn(), fetchResult: vi.fn(), batchWait: vi.fn(), cancelJob: vi.fn(),
}))
vi.mock('./api', () => api)

const capability = { jobId: 'first', token: 'test-token', expiresAt: '2099-01-01T00:00:00Z' }
const queued: Job = {
  jobId: capability.jobId, operation: 'image-convert', status: 'queued', progress: 0, total: 1,
  expiresAt: capability.expiresAt, createdAt: new Date().toISOString(), queuePosition: 3,
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  localStorage.clear()
  window.history.replaceState({}, '', '/convert/images')
  api.batchWait.mockResolvedValue(0)
  api.createJob.mockResolvedValue(capability)
  api.getJob.mockResolvedValue(queued)
  api.cancelJob.mockResolvedValue(undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

function submit(count: number) {
  const { container } = render(<App />)
  const files = Array.from({ length: count }, (_, n) => new File(['x'], n + '.png', { type: 'image/png' }))
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files } })
  fireEvent.click(screen.getByRole('button', { name: 'Начать обработку' }))
}

it('does not invent a position before acceptance or with an older API', () => {
  expect(queueLabel(null, 'ru')).toBeNull()
  for (const queuePosition of [null, undefined, -1, 0, 0.5, NaN]) {
    expect(queueLabel({ ...queued, queuePosition }, 'ru')).toBe('Задание в очереди')
  }
  expect(queueLabel({ ...queued, status: 'running' }, 'ru')).toBeNull()
  expect(queueLabel({ ...queued, waitingForPrevious: true }, 'en')).toBe('Waiting for the previous batch to finish')
})

it('shows live ranks until processing starts, without persisting stale ranks', async () => {
  api.getJob.mockResolvedValueOnce(queued)
    .mockResolvedValueOnce({ ...queued, queuePosition: 1 })
    .mockResolvedValueOnce({ ...queued, status: 'running' })
  submit(1)
  await advance(0)
  expect(screen.getByText('Место в очереди — 3')).toBeInTheDocument()
  expect(localStorage.getItem('gpthub-tracked-jobs-v1')).not.toContain('queuePosition')
  await advance(1200)
  expect(screen.getByText('Место в очереди — 1')).toBeInTheDocument()
  await advance(1200)
  expect(screen.getByText('Обработка на сервере')).toBeInTheDocument()
  expect(screen.queryByText(/Место в очереди/)).not.toBeInTheDocument()
})

it('publishes the current batch position immediately after the first status response', async () => {
  api.createJob.mockResolvedValueOnce(capability).mockResolvedValueOnce({ ...capability, jobId: 'second' })
  submit(21)
  await advance(0)
  expect(screen.getByText('Партия 1 / 2 · Место в очереди — 3')).toBeInTheDocument()
  expect(api.getJob).toHaveBeenCalledOnce()
})

it('shows independent positions and dependencies for jobs reopened in My results', async () => {
  const item = { group: 'parts', created: Date.now(), operation: queued.operation, count: 1, total: 2 }
  remember({ ...item, first: 1, capability })
  remember({ ...item, first: 2, capability: { ...capability, jobId: 'second' } })
  api.getJob.mockResolvedValueOnce(queued).mockResolvedValueOnce({
    ...queued, jobId: 'second', waitingForPrevious: true, queuePosition: null,
  })
  const { container } = render(<Results language="en" />)
  container.querySelector('dialog')!.showModal = vi.fn()
  fireEvent.click(screen.getByRole('button', { name: 'My results' }))
  await advance(0)
  expect(screen.getByText('1–1 · Queue position — 3')).toBeInTheDocument()
  expect(screen.getByText('2–2 · Waiting for the previous batch to finish')).toBeInTheDocument()
})

it('shows the preview rank and removes it when processing begins', async () => {
  vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 100, height: 100, close: vi.fn() }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(new Blob(['crop'])))
  api.getJob.mockResolvedValueOnce(queued).mockResolvedValueOnce({ ...queued, status: 'running' })
  render(<ModelExplorer file={new File(['test'], 'image.png')} model="standard" scale={2} strength={100} language="ru" />)
  fireEvent.click(screen.getByRole('button', { name: 'Проба выбранного режима' }))
  await advance(0)
  expect(screen.getByRole('button', { name: 'Место в очереди — 3' })).toBeDisabled()
  await advance(900)
  expect(screen.getByRole('button', { name: 'Готовим пробу…' })).toBeDisabled()
})
