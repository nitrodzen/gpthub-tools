import type { Job, JobCapability, Operation } from './api'

const PREFIX = 'gpthub-result-v1:'
export const RESULTS_CHANGED = 'gpthub-results-changed'

// Keep each part in its own key. Another open tab may be submitting jobs too.
// Neither the files nor their names are needed to recover an accepted job.
export type Receipt = {
  group: string
  created: number
  operation: Operation
  first: number
  count: number
  total: number
  capability: JobCapability
}

export function preference(key: string) {
  try { return localStorage.getItem(key) } catch { return null }
}

export function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
    return true
  } catch { return false }
}

function keyOf(item: Receipt) {
  return PREFIX + item.group + ':' + item.first
}

export function remember(item: Receipt) {
  if (!item.capability.token || !item.capability.jobId) return false
  const saved = store(keyOf(item), JSON.stringify(item))
  if (saved) window.dispatchEvent(new Event(RESULTS_CHANGED))
  return saved
}

export function forget(item: Receipt) {
  try {
    const key = keyOf(item)
    const current = JSON.parse(preference(key) || 'null') as Receipt | null
    if (current?.capability.jobId !== item.capability.jobId) return
    localStorage.removeItem(key)
    window.dispatchEvent(new Event(RESULTS_CHANGED))
  } catch { /* Storage may be disabled. */ }
}

export function receipts(): Receipt[] {
  const result: Receipt[] = []
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(PREFIX)) continue
      try {
        const item = JSON.parse(localStorage.getItem(key) || 'null') as Receipt
        if (!item?.capability?.token || !item.capability.jobId || keyOf(item) !== key ||
          !(Date.parse(item.capability.expiresAt) > Date.now())) {
          localStorage.removeItem(key)
          continue
        }
        result.push(item)
      } catch { /* Ignore a corrupt record without affecting other submissions. */ }
    }
  } catch { /* Browsing without persistent storage still allows direct downloads. */ }
  return result.sort((a, b) => b.created - a.created || a.first - b.first)
}

export function recordStatus(item: Receipt, job: Job) {
  if (job.status === 'cancelled') return forget(item)
  if (!job.expiresAt || job.expiresAt === item.capability.expiresAt) return
  const current = preference(keyOf(item))
  if (!current) return
  try {
    const previous = JSON.parse(current) as Receipt
    if (previous.capability.jobId === item.capability.jobId && previous.capability.expiresAt !== job.expiresAt) {
      remember({ ...item, capability: { ...item.capability, expiresAt: job.expiresAt } })
    }
  } catch { /* Bad local data must not prevent processing. */ }
}
