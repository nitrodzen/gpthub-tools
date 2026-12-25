import { Results } from './Results'
import { canRestore, forget, preference, receipts, recordStatus, remember, store, type Receipt } from './resultHistory'
import { BatchPanel, save, saveUrl } from './BatchPanel'
import { canLeave, newQueue, running, runQueue, splitBatches, submitWhenReady, type Queue } from './batches'
import { ToolIcon, UploadArt } from './ToolIcons'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { cancelJob, fetchResult, getJob, type Job, type JobCapability, type Operation } from './api'
import { getCopy, queueLabel, type Language } from './i18n'
import { ImageComparison, ModelExplorer, ModelPicker } from './ImageLab'

const QrTool = lazy(() => import('./QrTool').catch(() => ({
  default: ({ ru }: { ru: boolean }) => <p role="alert">
    {ru ? 'Не удалось загрузить генератор QR-кодов. ' : 'Could not load the QR generator. '}
    <a href="/qr">{ru ? 'Попробовать ещё раз' : 'Try again'}</a>
  </p>,
})))

type Tab = 'qr' | 'upscale' | 'remove' | 'studio' | 'convert'
type ConvertMode = 'images' | 'documents' | 'pdf'
type PdfAction = 'pdf-merge' | 'pdf-split' | 'images-to-pdf' | 'pdf-to-images'
type DocumentAction = 'word-to-pdf' | 'pdf-to-word' | 'word-to-excel' | 'excel-to-word' | 'ocr'
type CsvDelimiter = 'auto' | 'comma' | 'semicolon' | 'tab' | 'pipe'
type CsvEncoding = 'auto' | 'utf-8' | 'windows-1251'
type Theme = 'light' | 'dark'
type FormError = { message: string; code?: string }
type TrackedJob = {
  capability: JobCapability
  receipt?: Receipt
  tab: Tab
  operation: Operation
  sourceFiles: File[]
  fileCount: number
  scale: number
  model: string
  submittedAt: number
  inputPixels: number
  job: Job | null
  error: FormError | null
  resultUrl: string | null
  seen: boolean
}
type TrackedJobs = Partial<Record<Tab, TrackedJob>>

const MAX_UPSCALE_OUTPUT_PIXELS = 200_000_000
const TRACKED_JOBS_STORAGE_KEY = 'gpthub-tracked-jobs-v1'
const DEFAULT_DOCUMENT_ACTION: DocumentAction = 'word-to-pdf'
const DOCUMENT_ACTIONS: DocumentAction[] = ['word-to-pdf', 'pdf-to-word', 'word-to-excel', 'excel-to-word', 'ocr']
const DOCUMENT_OPERATIONS: Record<DocumentAction, Operation> = {
  'word-to-pdf': 'document-convert',
  'pdf-to-word': 'document-convert',
  'word-to-excel': 'word-to-excel',
  'excel-to-word': 'excel-to-word',
  'ocr': 'ocr',
}
const DOCUMENT_ACCEPTS: Record<DocumentAction, string> = {
  'word-to-pdf': '.doc,.docx,.odt,.rtf',
  'pdf-to-word': '.pdf',
  'word-to-excel': '.doc,.docx,.odt,.rtf',
  'excel-to-word': '.xls,.xlsx,.ods,.csv',
  'ocr': '.pdf,.png,.jpg,.jpeg,.webp,.heic,.heif,.tif,.tiff,.bmp',
}
const READY_FAVICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="18" fill="#18a86b"/><path fill="none" stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="7" d="m17 33 10 10 21-23"/></svg>')}`

function setFavicon(href: string) {
  let icon = document.querySelector<HTMLLinkElement>('link[rel~="icon"]')
  if (!icon) {
    icon = document.createElement('link')
    icon.rel = 'icon'
    icon.type = 'image/svg+xml'
    document.head.append(icon)
  }
  icon.href = href
}

function isRunning(job: Job | null) {
  return !job || job.status === 'queued' || job.status === 'running'
}

function readTrackedJobs(): TrackedJobs {
  try {
    const stored = JSON.parse(preference(TRACKED_JOBS_STORAGE_KEY) || '{}') as Record<string, Partial<TrackedJob>>
    const restored: TrackedJobs = {}
    for (const tab of ['upscale', 'remove', 'studio', 'convert', 'qr'] as Tab[]) {
      const entry = stored[tab]
      if (!entry?.capability?.jobId || !entry.capability.token || !entry.operation) continue
      if (!canRestore(entry.job?.expiresAt || entry.capability.expiresAt, isRunning(entry.job ?? null))) continue
      restored[tab] = {
        capability: entry.capability,
        receipt: entry.receipt || {
          group: entry.capability.jobId, created: entry.submittedAt || Date.now(), operation: entry.operation,
          first: 1, total: entry.fileCount || 1, count: entry.fileCount || 1, capability: entry.capability,
        },
        tab,
        operation: entry.operation,
        sourceFiles: [],
        fileCount: entry.fileCount || 1,
        scale: entry.scale || 2,
        model: entry.model || 'standard',
        submittedAt: entry.submittedAt || Date.now(),
        inputPixels: entry.inputPixels || 0,
        job: entry.job || null,
        error: entry.error || null,
        resultUrl: null,
        seen: Boolean(entry.seen),
      }
    }
    return restored
  } catch {
    return {}
  }
}

async function imagePixelCount(file: File) {
  const bitmap = await createImageBitmap(file)
  const pixels = bitmap.width * bitmap.height
  bitmap.close()
  return pixels
}

export function estimateDuration(operation: Operation, scale: number, fileCount: number, inputPixels = 0) {
  const count = Math.max(1, fileCount)
  const megapixels = inputPixels / 1_000_000
  if (operation === 'upscale') return Math.round((scale === 4 ? 90 * count + megapixels * 30 : 60 * count + megapixels * 12))
  if (operation === 'remove-background') return 60 * count
  if (operation === 'document-convert' || operation === 'word-to-excel' || operation === 'excel-to-word') return 45 * count
  if (operation === 'pdf-to-images') return 75
  return Math.max(8, 8 * count)
}

export function formatDuration(seconds: number, language: Language) {
  const rounded = Math.max(0, Math.ceil(seconds))
  if (rounded < 60) return `${rounded} ${language === 'ru' ? 'сек' : 'sec'}`
  const minutes = Math.floor(rounded / 60)
  const remainder = rounded % 60
  if (!remainder) return `${minutes} ${language === 'ru' ? 'мин' : 'min'}`
  return `${minutes} ${language === 'ru' ? 'мин' : 'min'} ${remainder} ${language === 'ru' ? 'сек' : 'sec'}`
}

const routeForTab: Record<Tab, string> = {
  upscale: '/upscale',
  remove: '/remove-background',
  qr: '/qr',
  studio: '/prepare-image',
  convert: '/convert/images',
}

function routeState() {
  const path = window.location.pathname
  const tab: Tab = path === '/qr' ? 'qr' : path.startsWith('/prepare-image') ? 'studio' : path.startsWith('/remove-background') ? 'remove' : path.startsWith('/convert') ? 'convert' : 'upscale'
  const mode: ConvertMode = path.startsWith('/convert/documents')
    ? 'documents'
    : path.startsWith('/convert/pdf')
      ? 'pdf'
      : 'images'
  const documentAction = DOCUMENT_ACTIONS.find((action) => path === `/convert/documents/${action}` || path.startsWith(`/convert/documents/${action}/`)) || DEFAULT_DOCUMENT_ACTION
  const normalizeDocumentsRoute = path === '/convert/documents' || path === '/convert/documents/'
  return { tab, mode, documentAction, normalizeDocumentsRoute }
}

function SunIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v2m0 14v2M3 12h2m14 0h2M5.64 5.64l1.42 1.42m9.88 9.88 1.42 1.42M18.36 5.64l-1.42 1.42M7.06 16.94l-1.42 1.42"/><circle cx="12" cy="12" r="4"/></svg>
}

function UploadIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/></svg>
}

function SparkIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5L12 3ZM18.5 15l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2Z"/></svg>
}

function Hint({ text, below = false }: { text: string; below?: boolean }) {
  return <span className={`hint ${below ? 'hint-below' : ''}`} data-tip={text} aria-label={text} tabIndex={0}>i</span>
}

const ZOOM_STEP = 0.25
const MAX_ZOOM = 4

export function ZoomPane({ label, src, checkerboard, copy }: { label: string; src: string; checkerboard: boolean; copy: ReturnType<typeof getCopy> }) {
  const viewport = useRef<HTMLDivElement>(null)
  const drag = useRef<{ startX: number; startY: number; originX: number; originY: number; moved: boolean } | null>(null)
  const suppressClick = useRef(false)
  const [{ zoom, position }, setView] = useState({ zoom: 1, position: { x: 0, y: 0 } })

  useEffect(() => {
    setView({ zoom: 1, position: { x: 0, y: 0 } })
  }, [src])

  const clampPosition = useCallback((next: { x: number; y: number }, level: number) => {
    const bounds = viewport.current?.getBoundingClientRect()
    if (!bounds) return next
    const maxX = (bounds.width * (level - 1)) / 2
    const maxY = (bounds.height * (level - 1)) / 2
    return { x: Math.max(-maxX, Math.min(maxX, next.x)), y: Math.max(-maxY, Math.min(maxY, next.y)) }
  }, [])

  const setZoomLevel = useCallback((next: number | ((current: number) => number)) => {
    setView((current) => {
      const requested = typeof next === 'function' ? next(current.zoom) : next
      const bounded = Math.max(1, Math.min(MAX_ZOOM, Math.round(requested * 100) / 100))
      return { zoom: bounded, position: bounded === 1 ? { x: 0, y: 0 } : clampPosition(current.position, bounded) }
    })
  }, [clampPosition])

  const panBy = useCallback((x: number, y: number) => {
    setView((current) => ({ ...current, position: clampPosition({ x: current.position.x + x, y: current.position.y + y }, current.zoom) }))
  }, [clampPosition])

  const toggleZoom = () => setZoomLevel(zoom === 1 ? 2 : 1)

  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      setZoomLevel((current) => current + (event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP))
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [setZoomLevel])

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (zoom === 1) return
    drag.current = { startX: event.clientX, startY: event.clientY, originX: position.x, originY: position.y, moved: false }
    if (event.currentTarget.setPointerCapture) event.currentTarget.setPointerCapture(event.pointerId)
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const activeDrag = drag.current
    if (!activeDrag) return
    const distanceX = event.clientX - activeDrag.startX
    const distanceY = event.clientY - activeDrag.startY
    if (Math.abs(distanceX) > 3 || Math.abs(distanceY) > 3) activeDrag.moved = true
    setView((current) => ({
      ...current,
      position: clampPosition({
        x: activeDrag.originX + distanceX,
        y: activeDrag.originY + distanceY,
      }, current.zoom),
    }))
  }

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    suppressClick.current = Boolean(drag.current?.moved)
    drag.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture?.(event.pointerId)
  }

  const onClick = () => {
    if (suppressClick.current) {
      suppressClick.current = false
      return
    }
    toggleZoom()
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const distance = event.shiftKey ? 64 : 24
    const directions: Record<string, [number, number]> = {
      ArrowLeft: [-distance, 0], ArrowRight: [distance, 0], ArrowUp: [0, -distance], ArrowDown: [0, distance],
    }
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleZoom(); return }
    if (event.key === '+' || event.key === '=') { event.preventDefault(); setZoomLevel(zoom + ZOOM_STEP); return }
    if (event.key === '-') { event.preventDefault(); setZoomLevel(zoom - ZOOM_STEP); return }
    if (event.key === '0') { event.preventDefault(); setZoomLevel(1); return }
    if (directions[event.key] && zoom > 1) {
      event.preventDefault()
      panBy(...directions[event.key])
    }
  }

  return (
    <section className={`compare-pane ${checkerboard ? 'checkerboard' : ''}`}>
      <header className="compare-pane-head">
        <strong>{label}</strong>
        <div className="compare-pane-controls" aria-label={`${copy.zoomLevel}: ${label}`}>
          <button type="button" onClick={() => setZoomLevel(zoom - ZOOM_STEP)} disabled={zoom === 1} aria-label={`${copy.zoomOut}: ${label}`} title={copy.zoomOut}>−</button>
          <output aria-label={`${label}: ${copy.zoomLevel}`}>{Math.round(zoom * 100)}%</output>
          <button type="button" onClick={() => setZoomLevel(zoom + ZOOM_STEP)} disabled={zoom === MAX_ZOOM} aria-label={`${copy.zoomIn}: ${label}`} title={copy.zoomIn}>+</button>
          <button type="button" onClick={() => setZoomLevel(1)} disabled={zoom === 1} aria-label={`${copy.resetZoom}: ${label}`} title={copy.resetZoom}>↺</button>
        </div>
      </header>
      <div
        ref={viewport}
        className={`zoom-viewport ${zoom > 1 ? 'is-zoomed' : ''}`}
        role="button"
        tabIndex={0}
        aria-label={`${label}: ${copy.zoomLevel} ${Math.round(zoom * 100)}%`}
        aria-pressed={zoom > 1}
        style={{ touchAction: zoom > 1 ? 'none' : 'pan-y' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        <div className="zoom-media" style={{ transform: `translate3d(${position.x}px, ${position.y}px, 0) scale(${zoom})` }}>
          <img src={src} alt={label} draggable={false} />
        </div>
      </div>
    </section>
  )
}

function FileDrop({ files, accept, onAdd, copy }: { files: File[]; accept: string; onAdd: (files: File[]) => void; copy: ReturnType<typeof getCopy> }) {
  const input = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)

  const image = accept.includes('.png')
  const mixed = image && accept.includes('.pdf')
  const formats = accept.split(',').filter(ext => ext !== '.jpeg' && ext !== '.tif').map(ext => ext.slice(1).toUpperCase()).join(' · ')
  const choose = () => input.current?.click()
  useEffect(() => {
    if (!image) return
    const paste = (event: ClipboardEvent) => {
      if (event.defaultPrevented || document.querySelector('dialog[open]')) return
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]')) return
      const images = Array.from(event.clipboardData?.files || []).filter(file =>
        /^image\/(png|jpeg|webp|heic|heif|tiff|bmp)$/i.test(file.type))
      if (images.length) {
        event.preventDefault()
        onAdd(images)
      }
    }
    document.addEventListener('paste', paste)
    return () => document.removeEventListener('paste', paste)
  }, [image, onAdd])
  return (
    <div
      className={`dropzone ${dragging ? 'is-dragging' : ''} ${files.length ? 'has-files' : ''}`}
      role="button"
      tabIndex={0}
      onClick={choose}
      onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose() } }}
      onDragOver={(event) => { event.preventDefault(); setDragging(true) }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault()
        setDragging(false)
        onAdd(Array.from(event.dataTransfer.files))
      }}
      aria-label={files.length ? copy.addMore : copy.browse} aria-describedby="file-hint"
    >
      <input
        ref={input}
        type="file"
        hidden
        multiple
        accept={accept}
        onChange={(event) => {
          onAdd(Array.from(event.target.files || []))
          event.target.value = ''
        }}
      />
      {!files.length && <UploadArt image={image} />}
      {!files.length && <strong>{copy.drop}</strong>}
      <span className="choose-files"><UploadIcon />{files.length ? copy.addMore : copy.browse}</span>
      <small id="file-hint">
        <span>{formats}</span>
        <span>{mixed ? copy.limits : image ? copy.imageLimit : copy.documentLimit}</span>
      </small>
      {image && !files.length && <span className="paste-hint">{copy.paste} <kbd>{/Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl'} + V</kbd></span>}
      {files.length > 0 && <span className="file-count">{files.length}</span>}
    </div>
  )
}

function FileList({ files, setFiles, copy }: { files: File[]; setFiles: (files: File[]) => void; copy: ReturnType<typeof getCopy> }) {
  if (!files.length) return null
  const move = (index: number, delta: number) => {
    const next = [...files]
    const target = index + delta
    if (target < 0 || target >= next.length) return
    ;[next[index], next[target]] = [next[target], next[index]]
    setFiles(next)
  }
  return (
    <div className="file-list">
      <div className="file-list-head"><span>{copy.fileCount} {files.length} · {formatBytes(files.reduce((sum, file) => sum + file.size, 0))}</span><button className="text-button" onClick={() => setFiles([])}>{copy.clear}</button></div>
      {files.map((file, index) => (
        <div className="file-row" key={`${file.name}-${file.size}-${file.lastModified}-${index}`}>
          <span className="file-index">{index + 1}</span>
          <span className="file-info"><strong>{file.name}</strong><small>{formatBytes(file.size)}</small></span>
          <span className="file-actions">
            <button disabled={index === 0} onClick={() => move(index, -1)} title={copy.moveUp} aria-label={copy.moveUp}>↑</button>
            <button disabled={index === files.length - 1} onClick={() => move(index, 1)} title={copy.moveDown} aria-label={copy.moveDown}>↓</button>
            <button className="remove-file" onClick={() => setFiles(files.filter((_, fileIndex) => fileIndex !== index))} title={copy.removeFile} aria-label={copy.removeFile}>×</button>
          </span>
        </div>
      ))}
    </div>
  )
}

function formatBytes(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export default function App() {
  const [initial] = useState(routeState)
  const [tab, setTab] = useState<Tab>(initial.tab)
  const [mode, setMode] = useState<ConvertMode>(initial.mode)
  const [documentAction, setDocumentAction] = useState<DocumentAction>(initial.documentAction)
  const [pdfAction, setPdfAction] = useState<PdfAction>('pdf-merge')
  const [files, setFiles] = useState<File[]>([])
  const batches = useMemo(() => splitBatches(files), [files])
  const [queues, setQueues] = useState<Partial<Record<Tab, Queue>>>({})
  const controllers = useRef<Partial<Record<Tab, AbortController>>>({})
  const queue = queues[tab]
  const queueActive = running(queue)
  const hasQueue = Object.values(queues).some(item => item && running(item) && !canLeave(item))
  const [batchKey, setBatchKey] = useState(0)
  const [language, setLanguage] = useState<Language>(() => (preference('gpthub-language') as Language) || 'ru')
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = preference('gpthub-theme') as Theme | null
    return saved || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  })
  const [format, setFormat] = useState('webp')
  const [quality, setQuality] = useState(100)
  const [scale, setScale] = useState(2)
  const [model, setModel] = useState('standard')
  const [strength, setStrength] = useState(100)
  const [faceRestoration, setFaceRestoration] = useState(0)
  const [backgroundPreset, setBackgroundPreset] = useState('fast')
  const [removeBackground, setRemoveBackground] = useState(true)
  const [enhance, setEnhance] = useState(false)
  const [background, setBackground] = useState('transparent')
  const [ocrFormat, setOcrFormat] = useState('docx')
  const [ocrLanguage, setOcrLanguage] = useState('rus+eng')
  const [maxWidth, setMaxWidth] = useState('')
  const [maxHeight, setMaxHeight] = useState('')
  const [ranges, setRanges] = useState('1-3')
  const [splitMode, setSplitMode] = useState('ranges')
  const [pageSize, setPageSize] = useState('a4')
  const [orientation, setOrientation] = useState('auto')
  const [margin, setMargin] = useState(10)
  const [dpi, setDpi] = useState(150)
  const [csvDelimiter, setCsvDelimiter] = useState<CsvDelimiter>('auto')
  const [csvEncoding, setCsvEncoding] = useState<CsvEncoding>('auto')
  const [trackedJobs, setTrackedJobs] = useState<TrackedJobs>(readTrackedJobs)
  const [error, setError] = useState<FormError | null>(null)
  const [pending, setPending] = useState<Partial<Record<Tab, number>>>({})
  const submitting = Object.keys(pending).length > 0
  const isSubmittingHere = pending[tab] !== undefined
  const waitUntil = pending[tab]
  const [cancelling, setCancelling] = useState(false)
  const [clock, setClock] = useState(Date.now())
  const uploads = useRef<Partial<Record<Tab, AbortController>>>({})
  const trackedJobsRef = useRef<TrackedJobs>(trackedJobs)
  const tabRef = useRef<Tab>(tab)
  const previews = useRef(new Map<string, Promise<Blob>>())
  const initialTitleRef = useRef(document.title)
  const initialFaviconRef = useRef<string | null>(null)
  const notifiedJobIdsRef = useRef(new Set<string>())
  const copy = getCopy(language)
  const visibleTrackedJob = isSubmittingHere ? undefined : trackedJobs[tab]
  const visibleJob = visibleTrackedJob?.job || null
  const visibleBusy = Boolean(visibleTrackedJob && isRunning(visibleJob))
  const busy = isSubmittingHere || visibleBusy || queueActive
  const hasRunningJobs = submitting || Object.values(trackedJobs).some((entry) => entry && isRunning(entry.job))
  const completedJobs = Object.values(trackedJobs).filter((entry): entry is TrackedJob => Boolean(entry?.job?.status === 'succeeded'))
  const unreadReadyJobs = Object.values(trackedJobs).filter((entry): entry is TrackedJob => Boolean(entry?.job?.status === 'succeeded' && !entry.seen))
  const readyCountByTab = (target: Tab) => unreadReadyJobs.filter((entry) => entry.tab === target).length
    + Number(queues[target]?.phase === 'done' && target !== tab)
  const pollableJobsKey = Object.values(trackedJobs)
    .filter((entry): entry is TrackedJob => Boolean(entry && isRunning(entry.job)))
    .map(entry => entry.capability.jobId)
    .sort()
    .join('|')
  const preview = visibleJob?.status === 'succeeded' && visibleJob.resultType?.startsWith('image/')
    && visibleTrackedJob?.fileCount === 1 && !visibleTrackedJob.resultUrl ? visibleTrackedJob.capability : null

  const originalUrl = useMemo(() => {
    if (visibleTrackedJob?.sourceFiles.length !== 1 || !visibleTrackedJob.sourceFiles[0].type.startsWith('image/')) return null
    return URL.createObjectURL(visibleTrackedJob.sourceFiles[0])
  }, [visibleTrackedJob?.sourceFiles])

  useEffect(() => {
    if (!initial.normalizeDocumentsRoute) return
    window.history.replaceState({}, '', `/convert/documents/${DEFAULT_DOCUMENT_ACTION}${window.location.search}${window.location.hash}`)
  }, [initial.normalizeDocumentsRoute])
  useEffect(() => {
    const syncRoute = () => {
      const next = routeState()
      setTab(next.tab)
      setMode(next.mode)
      setDocumentAction(next.documentAction)
      setFiles([])
      setError(null)
      if (next.normalizeDocumentsRoute) {
        window.history.replaceState({}, '', `/convert/documents/${DEFAULT_DOCUMENT_ACTION}${window.location.search}${window.location.hash}`)
      }
    }
    window.addEventListener('popstate', syncRoute)
    return () => window.removeEventListener('popstate', syncRoute)
  }, [])
  useEffect(() => () => { if (originalUrl) URL.revokeObjectURL(originalUrl) }, [originalUrl])
  useEffect(() => { trackedJobsRef.current = trackedJobs }, [trackedJobs])
  useEffect(() => {
    // Migrate the most recent jobs from older versions without storing inputs.
    const known = new Set(receipts().map(item => item.capability.jobId))
    for (const entry of Object.values(trackedJobsRef.current)) {
      if (!entry || known.has(entry.capability.jobId) || entry.job?.status === 'cancelled') continue
      remember({
        group: entry.capability.jobId, created: entry.submittedAt, operation: entry.operation,
        first: 1, total: entry.fileCount, count: entry.fileCount,
        pending: isRunning(entry.job),
        capability: { ...entry.capability, expiresAt: entry.job?.expiresAt || entry.capability.expiresAt },
      })
    }
  }, [])
  useEffect(() => { tabRef.current = tab }, [tab])
  useEffect(() => {
    const persisted = Object.fromEntries(Object.entries(trackedJobs).map(([jobTab, entry]) => [jobTab, {
      ...entry,
      // Queue ranks are live snapshots. Recheck after reopening this tab.
      job: entry.job?.status === 'queued' ? { ...entry.job, queuePosition: undefined, waitingForPrevious: undefined } : entry.job,
      sourceFiles: [],
      resultUrl: null,
    }]))
    store(TRACKED_JOBS_STORAGE_KEY, JSON.stringify(persisted))
  }, [trackedJobs])
  useEffect(() => () => {
    Object.values(trackedJobsRef.current).forEach((entry) => {
      if (entry?.resultUrl) URL.revokeObjectURL(entry.resultUrl)
    })
  }, [])
  useEffect(() => { document.documentElement.dataset.theme = theme; store('gpthub-theme', theme) }, [theme])
  useEffect(() => { document.documentElement.lang = language; store('gpthub-language', language) }, [language])
  useEffect(() => {
    initialFaviconRef.current = document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.getAttribute('href') || '/favicon.svg'
    return () => {
      document.title = initialTitleRef.current
      setFavicon(initialFaviconRef.current || '/favicon.svg')
    }
  }, [])
  useEffect(() => {
    const isReady = completedJobs.length > 0 || Object.values(queues).some(item => item?.phase === 'done')
    document.title = isReady ? `${copy.tabReady} — GPTHub Tools` : initialTitleRef.current
    setFavicon(isReady ? READY_FAVICON : initialFaviconRef.current || '/favicon.svg')

    if (
      isReady
      && document.visibilityState === 'hidden'
      && typeof Notification !== 'undefined'
      && Notification.permission === 'granted'
    ) {
      const newReadyJobs = unreadReadyJobs.filter((entry) => !notifiedJobIdsRef.current.has(entry.capability.jobId))
      if (newReadyJobs.length) {
        newReadyJobs.forEach((entry) => notifiedJobIdsRef.current.add(entry.capability.jobId))
        new Notification('GPTHub Tools', { body: copy.notificationReady })
      }
    }
  }, [completedJobs, copy.notificationReady, copy.tabReady, unreadReadyJobs, queues])
  useEffect(() => {
    if (!hasRunningJobs) return
    setClock(Date.now())
    const timer = window.setInterval(() => setClock(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasRunningJobs])

  const forgetExpired = useCallback((entry: TrackedJob) => {
    if (entry.receipt) forget(entry.receipt)
    setTrackedJobs(jobs => {
      if (jobs[entry.tab]?.capability.jobId !== entry.capability.jobId) return jobs
      const next = { ...jobs }
      delete next[entry.tab]
      return next
    })
  }, [])

  useEffect(() => {
    if (!pollableJobsKey) return
    const controller = new AbortController()
    const { signal } = controller
    // Each tool advances independently. Slow responses never overlap for one job.
    const timers = new Map<Tab, number>()
    const poll = async (entry: TrackedJob) => {
      const jobTab = entry.tab
      const id = entry.capability.jobId
      if (signal.aborted || trackedJobsRef.current[jobTab]?.capability.jobId !== id) return
      let delay = 1200
      try {
        const job = await getJob(entry.capability, signal)
        if (signal.aborted) return
        if (entry.receipt) recordStatus(entry.receipt, job)
        const seen = job.status === 'succeeded' && jobTab === tabRef.current
        setTrackedJobs(jobs => {
          const latest = jobs[jobTab]
          if (!latest || latest.capability.jobId !== id) return jobs
          return { ...jobs, [jobTab]: { ...latest, job, error: null, seen: latest.seen || seen } }
        })
        if (!isRunning(job)) return
      } catch (caught) {
        if (signal.aborted) return
        const problem = caught as Error & { code?: string }
        if (['JOB_NOT_FOUND', 'FORBIDDEN'].includes(problem.code || '')) return forgetExpired(entry)
        delay = 5000
        setTrackedJobs(jobs => {
          const latest = jobs[jobTab]
          if (!latest || latest.capability.jobId !== id) return jobs
          return { ...jobs, [jobTab]: { ...latest, error: { message: problem.message, code: problem.code } } }
        })
      }
      timers.set(jobTab, window.setTimeout(() => void poll(entry), delay))
    }
    for (const entry of Object.values(trackedJobsRef.current)) {
      if (entry && isRunning(entry.job)) void poll(entry)
    }
    return () => {
      controller.abort()
      timers.forEach(timer => window.clearTimeout(timer))
    }
  }, [pollableJobsKey, forgetExpired])

  // Only load the visible image once. A download clicked while it is in flight
  // can share the same request. The job owns the URL until replaced or expired.
  useEffect(() => {
    if (!preview) return
    const entry = trackedJobsRef.current[tab]
    if (!entry || entry.capability.jobId !== preview.jobId) return
    let stopped = false
    const id = preview.jobId
    const pending = previews.current
    let request = pending.get(id)
    if (!request) {
      request = fetchResult(preview).finally(() => pending.delete(id))
      pending.set(id, request)
    }
    void request.then(blob => {
      if (stopped || trackedJobsRef.current[tab]?.capability.jobId !== id) return
      const resultUrl = URL.createObjectURL(blob)
      setTrackedJobs(jobs => {
        const latest = jobs[tab]
        if (!latest || latest.capability.jobId !== id) {
          URL.revokeObjectURL(resultUrl)
          return jobs
        }
        return { ...jobs, [tab]: { ...latest, resultUrl } }
      })
    }).catch(caught => {
      if (!stopped && ['JOB_NOT_FOUND', 'FORBIDDEN'].includes(caught?.code)) forgetExpired(entry)
      // An unavailable preview must not prevent a manual download.
    })
    return () => { stopped = true }
  }, [preview, tab, forgetExpired])

  useEffect(() => {
    setTrackedJobs((jobs) => {
      const entry = jobs[tab]
      if (!entry || entry.job?.status !== 'succeeded' || entry.seen) return jobs
      return { ...jobs, [tab]: { ...entry, seen: true } }
    })
  }, [tab])

  const navigateTab = (next: Tab) => {
    if (next === tab) return
    setTab(next)
    setMode('images')
    window.history.pushState({}, '', routeForTab[next])
    resetForm()
  }

  const navigateMode = (next: ConvertMode) => {
    if (tab === 'convert' && next === mode) return
    setMode(next)
    if (next === 'documents') {
      setDocumentAction(DEFAULT_DOCUMENT_ACTION)
      window.history.pushState({}, '', `/convert/documents/${DEFAULT_DOCUMENT_ACTION}`)
    } else {
      window.history.pushState({}, '', `/convert/${next}`)
    }
    resetForm()
  }

  const navigateDocumentAction = (next: DocumentAction) => {
    if (next === documentAction) return
    setDocumentAction(next)
    window.history.pushState({}, '', `/convert/documents/${next}`)
    resetForm()
  }

  const resetForm = () => {
    setFiles([])
    setError(null)
  }

  const addFiles = useCallback((incoming: File[]) => {
    if (!incoming.length) return
    setFiles(current => [...current, ...incoming])
    setError(null)
  }, [])

  let operation: Operation = 'upscale'
  if (tab === 'remove') operation = 'remove-background'
  if (tab === 'studio') operation = 'image-pipeline'
  if (tab === 'upscale' && scale === 1) operation = 'image-enhance'
  if (tab === 'convert' && mode === 'images') operation = 'image-convert'
  if (tab === 'convert' && mode === 'documents') operation = DOCUMENT_OPERATIONS[documentAction]
  if (tab === 'convert' && mode === 'pdf') operation = pdfAction
  const showsImageFormat = ['upscale', 'image-enhance', 'image-pipeline', 'remove-background', 'image-convert', 'pdf-to-images'].includes(operation)
  const showsQuality = showsImageFormat && (format === 'jpeg' || format === 'webp')
  const qualityLoss = 100 - quality
  const estimatedSavingMin = Math.min(70, Math.round((qualityLoss * 1.25) / 5) * 5)
  const estimatedSavingMax = Math.min(85, estimatedSavingMin + 15 + Math.round((qualityLoss * .25) / 5) * 5)
  const qualityHint = quality === 100
    ? copy.qualityHintMax
    : copy.qualityHintEstimate.replace('{min}', String(estimatedSavingMin)).replace('{max}', String(estimatedSavingMax))
  const formatHint = format === 'png' ? copy.formatPngHint : format === 'webp' ? copy.formatWebpHint : copy.formatJpegHint
  const dpiHint = dpi === 150 ? copy.dpi150Hint : copy.dpi300Hint
  const documentActionHelp = documentAction === 'word-to-pdf'
    ? copy.wordToPdfHelp
    : documentAction === 'pdf-to-word'
      ? copy.pdfToWordHelp
      : documentAction === 'word-to-excel'
        ? copy.wordToExcelHelp
        : copy.excelToWordHelp
  const documentActionNotice = documentAction === 'word-to-pdf'
    ? copy.wordToPdfNotice
    : documentAction === 'pdf-to-word'
      ? copy.pdfToWordNotice
      : documentAction === 'word-to-excel'
        ? copy.wordToExcelNotice
        : copy.excelToWordNotice

  const accept = useMemo(() => {
    if (tab !== 'convert' || mode === 'images' || (mode === 'pdf' && pdfAction === 'images-to-pdf')) return '.png,.jpg,.jpeg,.webp,.heic,.heif,.tif,.tiff,.bmp'
    if (mode === 'documents') return DOCUMENT_ACCEPTS[documentAction]
    return '.pdf'
  }, [tab, mode, documentAction, pdfAction])

  useEffect(() => {
    if (!hasQueue && !submitting) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [hasQueue, submitting])

  useEffect(() => {
    const active = controllers.current
    const pendingUploads = uploads.current
    return () => [...Object.values(active), ...Object.values(pendingUploads)].forEach(controller => controller.abort('detach'))
  }, [])

  const startQueue = (target: Tab, plan: Queue) => {
    if (controllers.current[target]) return
    const controller = new AbortController()
    controllers.current[target] = controller
    const publish = (next: Queue) => setQueues(previous => ({ ...previous, [target]: next }))
    publish(plan)
    void runQueue(plan, controller.signal, publish).finally(() => {
      delete controllers.current[target]
    })
  }

  const submit = async () => {
    if (uploads.current[tab] || busy) return
    if (!files.length) return setError({ message: copy.noFiles })
    if (operation === 'pdf-merge' && files.length < 2) return setError({ message: copy.needTwoPdfs })
    const targetTab = tab
    const targetOperation = operation
    const sourceFiles = [...files]
    const targetScale = scale
    const upload = new AbortController()
    uploads.current[targetTab] = upload
    const updateWait = (until = 0) => setPending(previous => ({ ...previous, [targetTab]: until }))
    updateWait()
    setError(null)
    const options: Record<string, unknown> = {}
    if (targetOperation === 'upscale' || targetOperation === 'image-enhance') Object.assign(options, { scale: targetScale, model, strength, faceRestoration, format, quality })
    if (targetOperation === 'image-pipeline') Object.assign(options, { scale: targetScale, model, strength, faceRestoration, format, quality, removeBackground, enhance, background, backgroundPreset, maxWidth: Number(maxWidth) || 0, maxHeight: Number(maxHeight) || 0 })
    if (targetOperation === 'ocr') Object.assign(options, { format: ocrFormat, language: ocrLanguage })
    if (targetOperation === 'remove-background') Object.assign(options, { format, quality, backgroundPreset })
    if (targetOperation === 'image-convert') Object.assign(options, { format, quality, maxWidth: Number(maxWidth) || 0, maxHeight: Number(maxHeight) || 0 })
    if (targetOperation === 'pdf-split') Object.assign(options, { mode: splitMode, ranges })
    if (targetOperation === 'images-to-pdf') Object.assign(options, { pageSize, orientation, margin })
    if (targetOperation === 'pdf-to-images') Object.assign(options, { format, quality, dpi })
    if (targetOperation === 'word-to-excel') Object.assign(options, { locale: language })
    if (targetOperation === 'excel-to-word') Object.assign(options, { locale: language, csvDelimiter, csvEncoding })
    try {
      let pixels = 0
      if (targetOperation === 'upscale' || targetOperation === 'image-pipeline') {
        for (const file of sourceFiles) {
          let filePixels = 0
          try {
            filePixels = await imagePixelCount(file)
          } catch {
            continue
          }
          pixels += filePixels
          if (filePixels * targetScale * targetScale > MAX_UPSCALE_OUTPUT_PIXELS) {
            const problem = new Error('The image is too large for the selected upscale factor') as Error & { code?: string }
            problem.code = 'IMAGE_TOO_LARGE'
            throw problem
          }
        }
      }
      if (batches.length > 1) {
        setTrackedJobs(jobs => {
          const previous = jobs[targetTab]
          if (previous?.resultUrl) URL.revokeObjectURL(previous.resultUrl)
          const next = { ...jobs }
          delete next[targetTab]
          return next
        })
        setBatchKey(key => key + 1)
        startQueue(targetTab, newQueue(targetOperation, options, batches))
        return
      }
      const started = Date.now()
      setClock(started)
      const created = await submitWhenReady(targetOperation, sourceFiles, options, upload.signal, updateWait)
      if (!created) return
      const item: Receipt = {
        group: created.jobId, created: started, operation: targetOperation,
        first: 1, count: sourceFiles.length, total: sourceFiles.length, capability: created,
      }
      const receipt = remember(item) ? item : undefined
      setQueues(previous => {
        if (!previous[targetTab]) return previous
        const next = { ...previous }
        delete next[targetTab]
        return next
      })
      setTrackedJobs((jobs) => {
        const replaced = jobs[targetTab]
        if (replaced?.resultUrl) URL.revokeObjectURL(replaced.resultUrl)
        return {
          ...jobs,
          [targetTab]: {
            capability: created,
            receipt,
            tab: targetTab,
            operation: targetOperation,
            sourceFiles,
            fileCount: sourceFiles.length,
            scale: targetScale,
            model,
            submittedAt: started,
            inputPixels: pixels,
            job: null,
            error: null,
            resultUrl: null,
            seen: false,
          },
        }
      })
    } catch (caught) {
      const problem = caught as Error & { code?: string }
      setError({ message: problem.message, code: problem.code })
    } finally {
      delete uploads.current[targetTab]
      setPending(previous => {
        const next = { ...previous }
        delete next[targetTab]
        return next
      })
    }
  }

  useEffect(() => {
    const expire = () => setTrackedJobs(jobs => {
      const next = { ...jobs }
      let changed = false
      for (const entry of Object.values(jobs)) {
        if (!entry?.job || isRunning(entry.job) || !(Date.parse(entry.job.expiresAt) <= Date.now())) continue
        if (entry.resultUrl) URL.revokeObjectURL(entry.resultUrl)
        delete next[entry.tab]
        changed = true
      }
      return changed ? next : jobs
    })
    const timer = window.setInterval(expire, 30000)
    return () => window.clearInterval(timer)
  }, [])

  const download = async () => {
    if (!visibleTrackedJob || !visibleJob) return
    try {
      const name = visibleJob.resultName || 'result'
      if (visibleTrackedJob.resultUrl && Date.parse(visibleJob.expiresAt) > Date.now()) {
        saveUrl(visibleTrackedJob.resultUrl, name)
        return
      }
      const blob = await (previews.current.get(visibleTrackedJob.capability.jobId) ?? fetchResult(visibleTrackedJob.capability))
      save({ blob, name })
    } catch (caught) {
      const code = (caught as { code?: string }).code
      if (code === 'JOB_NOT_FOUND' || code === 'FORBIDDEN') {
        forgetExpired(visibleTrackedJob)
        setError({ message: language === 'ru' ? 'Время хранения результата истекло.' : 'The result has expired.' })
      } else {
        window.alert(language === 'ru' ? 'Не удалось скачать результат. Попробуйте ещё раз.' : 'Download failed. Please try again.')
      }
    }
  }

  const cancel = async () => {
    if (!visibleTrackedJob || cancelling) return
    const targetTab = tab
    const targetJobId = visibleTrackedJob.capability.jobId
    setCancelling(true)
    setError(null)
    try {
      await cancelJob(visibleTrackedJob.capability)
      if (visibleTrackedJob.receipt) forget(visibleTrackedJob.receipt)
      setTrackedJobs((jobs) => {
        const removed = jobs[targetTab]
        if (!removed || removed.capability.jobId !== targetJobId) return jobs
        if (removed.resultUrl) URL.revokeObjectURL(removed.resultUrl)
        const { [targetTab]: _, ...remaining } = jobs
        return remaining
      })
      resetForm()
    } catch (caught) {
      const problem = caught as Error & { code?: string }
      setError({ message: problem.message || copy.cancelFailed, code: problem.code })
    } finally {
      setCancelling(false)
    }
  }

  const title = tab === 'qr' ? (language === 'ru' ? 'Генератор QR-кодов' : 'QR code generator') : tab === 'studio' ? (language === 'ru' ? 'Комбо-обработка' : 'Combo processing') : tab === 'upscale' ? copy.upscaleTitle : tab === 'remove' ? copy.removeTitle : copy.convertTitle
  const lead = tab === 'qr' ? (language === 'ru' ? 'Создайте QR-код прямо в браузере и скачайте его для экрана или печати.' : 'Create a QR code in your browser and download it for screen or print.') : tab === 'studio' ? (language === 'ru' ? 'Удаление фона, улучшение, увеличение и нужный размер — всё за один запуск.' : 'Background removal, enhancement, upscaling and resizing — all in one run.') : tab === 'upscale' ? copy.upscaleLead : tab === 'remove' ? copy.removeLead : copy.convertLead
  const visibleError = visibleTrackedJob?.error || visibleJob?.error || error
  const rangeError = visibleJob?.error?.details
  const localizedError = visibleJob?.operation === 'pdf-split' && rangeError?.pdfIndex && rangeError.pageCount
    ? copy.invalidPdfRange.replace('{index}', String(rangeError.pdfIndex)).replace('{pages}', String(rangeError.pageCount))
    : visibleError?.code ? copy.errors[visibleError.code] || visibleError.message : visibleError?.message
  const reconnecting = visibleBusy && visibleError?.code === 'NETWORK_ERROR'
  const localizedWarnings = (visibleJob?.warnings || []).map((warning) => copy.warnings[warning.code] || warning.message || warning.code)
  const startedAt = visibleJob?.createdAt ? Date.parse(visibleJob.createdAt) : visibleTrackedJob?.submittedAt
  const elapsedSeconds = startedAt ? Math.max(0, Math.floor((clock - startedAt) / 1000)) : 0
  const estimatedSeconds = estimateDuration(visibleTrackedJob?.operation || operation, visibleTrackedJob?.scale || scale, visibleTrackedJob?.fileCount || files.length, visibleTrackedJob?.inputPixels || 0)
  const activeOperation = visibleTrackedJob?.operation || operation
  const variableDuration = ['image-enhance', 'image-pipeline', 'ocr', 'remove-background'].includes(activeOperation) || (activeOperation === 'upscale' && (visibleTrackedJob?.model || model) !== 'standard')
  const queueStatus = queueLabel(visibleJob, language)
  const jobTitle = visibleJob?.status === 'succeeded' ? copy.ready
    : cancelling ? copy.cancelling
    : isSubmittingHere ? copy.uploading
    : visibleJob?.status === 'running' ? copy.running
    : queueStatus ?? copy.checkingStatus
  const progressPercent = visibleJob?.status === 'succeeded'
    ? 100
    : isSubmittingHere
      ? 4
      : visibleJob?.status === 'queued' || !visibleJob
        ? 8
        : variableDuration
          ? Math.max(8, Math.min(94, Math.round((visibleJob.progress / Math.max(1, visibleJob.total)) * 100)))
          : Math.min(94, Math.round(12 + (elapsedSeconds / estimatedSeconds) * 82))
  const remainingSeconds = Math.max(0, estimatedSeconds - elapsedSeconds)
  const progressMeta = visibleJob?.status === 'running'
    ? variableDuration
      ? `${copy.elapsed} ${formatDuration(elapsedSeconds, language)}`
      : remainingSeconds > 0
      ? `~${progressPercent}% · ${copy.remaining} ${formatDuration(remainingSeconds, language)} · ${copy.elapsed} ${formatDuration(elapsedSeconds, language)}`
      : `~${progressPercent}% · ${copy.almostDone} · ${copy.elapsed} ${formatDuration(elapsedSeconds, language)}`
    : visibleJob?.status === 'queued'
      ? `${copy.waitingToStart} · ${copy.elapsed} ${formatDuration(elapsedSeconds, language)}`
      : isSubmittingHere
        ? copy.uploading
        : ''

  return (
    <div className="app-shell">
      <div className="ambient ambient-one" /><div className="ambient ambient-two" />
      <header className="site-header">
        <a className="brand" href="/upscale" onClick={(event) => { event.preventDefault(); navigateTab('upscale') }}>
          <span className="brand-mark"><SparkIcon /></span>
          <span><strong>GPTHub Tools</strong><small>{copy.brandTag}</small></span>
        </a>
        <nav className="tabs" aria-label={language === 'ru' ? 'Инструменты' : 'Tools'}>
          {(['upscale', 'remove', 'studio', 'convert', 'qr'] as Tab[]).map((item) => (
            (() => {
              const label = item === 'qr' ? 'QR' : item === 'studio' ? (language === 'ru' ? 'Комбо' : 'Combo') : item === 'upscale' ? copy.upscale : item === 'remove' ? copy.remove : copy.convert
              const readyCount = readyCountByTab(item)
              return <button
                key={item}
                aria-current={tab === item ? 'page' : undefined}
                className={tab === item ? 'active' : ''}
                aria-label={readyCount ? `${label}: ${copy.tabReadyBadge.replace('{count}', String(readyCount))}` : label}
                onClick={() => navigateTab(item)}
              >
                <ToolIcon name={item} />
                <span className="tab-label">{label}</span>
                {item === 'remove' && <span className="tab-short">{language === 'ru' ? 'Фон' : 'BG'}</span>}
                {readyCount > 0 && <span className="tab-ready-badge" aria-hidden="true">✓ {readyCount}</span>}
              </button>
            })()
          ))}
        </nav>
        <div className="header-actions">
          <Results language={language} />
          <button className="icon-button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} title={copy.theme} aria-label={copy.theme}><SunIcon /></button>
          <button className="language-button" aria-label={copy.language} onClick={() => setLanguage(language === 'ru' ? 'en' : 'ru')}>
            <span className="language-full">{copy.language}</span>
            <span className="language-short">{language === 'ru' ? 'EN' : 'RU'}</span>
          </button>
        </div>
      </header>

      <main>
        <section className="hero-copy">
          <h1>{title}</h1>
          <p>{lead}</p>
        </section>

        {tab === 'convert' && (
          <div className="mode-switcher">
            {(['images', 'documents', 'pdf'] as ConvertMode[]).map((item) => (
              <button key={item} aria-pressed={mode === item} className={mode === item ? 'active' : ''} onClick={() => navigateMode(item)}>
                <ToolIcon name={item} />
                <strong>{item === 'images' ? copy.images : item === 'documents' ? copy.documents : copy.pdf}</strong>
                <small>{item === 'images' ? copy.imageHelp : item === 'documents' ? copy.documentHelp : copy.pdfHelp}</small>
              </button>
            ))}
          </div>
        )}

        {tab === 'convert' && mode === 'pdf' && (
          <div className="pdf-actions">
            {([
              ['pdf-merge', copy.merge], ['pdf-split', copy.split], ['images-to-pdf', copy.imagesToPdf], ['pdf-to-images', copy.pdfToImages],
            ] as [PdfAction, string][]).map(([value, label]) => (
              <button key={value} aria-pressed={pdfAction === value} className={pdfAction === value ? 'active' : ''} onClick={() => { if (pdfAction !== value) { setPdfAction(value); resetForm() } }}>{label}</button>
            ))}
          </div>
        )}

        {tab === 'convert' && mode === 'documents' && (
          <div className="pdf-actions document-actions">
            {([
              ['word-to-pdf', copy.wordToPdf], ['pdf-to-word', copy.pdfToWord],
              ['word-to-excel', copy.wordToExcel], ['excel-to-word', copy.excelToWord], ['ocr', language === 'ru' ? 'Распознать текст' : 'Recognize text'],
            ] as [DocumentAction, string][]).map(([value, label]) => (
              <button key={value} className={documentAction === value ? 'active' : ''} aria-pressed={documentAction === value} onClick={() => navigateDocumentAction(value)}>{label}</button>
            ))}
          </div>
        )}

        {tab === 'qr' ? <Suspense fallback={<p role="status">{language === 'ru' ? 'Загружаем генератор…' : 'Loading generator…'}</p>}>
          <QrTool ru={language === 'ru'} />
        </Suspense> : <><section className="workspace-card">
          {queue && <BatchPanel key={tab + batchKey} queue={queue} language={language} stop={() => controllers.current[tab]?.abort()} retry={() => startQueue(tab, queue)} />}
          <div className="workspace-grid">
            <div className="upload-column">
              <div className="settings-head"><span>01</span><strong>{copy.files}</strong></div>
              <FileDrop files={files} accept={accept} onAdd={addFiles} copy={copy} />
              {batches.length > 1 && !queueActive && <div className="notice" role="status"><p>
                {copy.batchHint.replace('{files}', String(files.length)).replace('{batches}', String(batches.length))} {copy.keepOpen}
              </p></div>}
              <FileList files={files} setFiles={setFiles} copy={copy} />
              {tab === 'upscale' && <ModelExplorer file={files[0]} model={model} scale={scale} strength={strength} faceRestoration={faceRestoration} language={language} />}
            </div>
            <div className="settings-column">
              <div className="settings-head"><span>02</span><strong>{language === 'ru' ? 'Настройки' : 'Settings'}</strong></div>
              {(tab === 'upscale' || tab === 'studio') && <>
                {scale !== 1 && <ModelPicker model={model} language={language} onChange={value => { setModel(value); if (value === 'photo') setScale(2) }} />}
                <div className="field"><label>{copy.scale}</label><div className="segmented scale-options">
                  <button className={scale === 1 ? 'active' : ''} onClick={() => { setScale(1); setModel('standard') }}>{language === 'ru' ? 'Без увеличения' : 'No enlargement'}</button>
                  <button className={scale === 2 ? 'active' : ''} onClick={() => setScale(2)}>2×</button>
                  <button disabled={model === 'photo'} className={scale === 4 ? 'active' : ''} onClick={() => setScale(4)}>4×</button>
                </div></div>
                <div className="field"><label htmlFor="enhancement-strength">{language === 'ru' ? 'Сила улучшения' : 'Enhancement strength'} <output>{strength}%</output></label><input id="enhancement-strength" type="range" min="0" max="100" step="10" value={strength} onChange={event => setStrength(Number(event.target.value))} /><small className="field-help">{language === 'ru' ? 'Уменьшите, чтобы бережнее сохранить исходную фактуру.' : 'Lower it to preserve more of the original texture.'}</small></div>
                <div className="field"><label htmlFor="face-restoration">{language === 'ru' ? 'Дорисовка лица' : 'Face reconstruction'}</label><select id="face-restoration" value={faceRestoration} onChange={event => setFaceRestoration(Number(event.target.value))}><option value={0}>{language === 'ru' ? 'Выключена' : 'Off'}</option><option value={50}>{language === 'ru' ? 'Бережная' : 'Gentle'}</option><option value={100}>{language === 'ru' ? 'Сильная — для размытых фото' : 'Strong — for blurry photos'}</option></select><small className="field-help">{language === 'ru' ? 'Восстанавливает детали распознанных лиц. Сильный режим может менять черты; волосы и закрытые участки восстанавливаются слабее.' : 'Reconstructs detected faces. Strong mode can change facial features; hair and occluded areas recover less reliably.'}</small></div>
              </>}
              {tab === 'studio' && <><label className="check-field"><input type="checkbox" checked={removeBackground} onChange={event => setRemoveBackground(event.target.checked)} />{language === 'ru' ? 'Удалить фон' : 'Remove background'}</label><label className="check-field"><input type="checkbox" checked={enhance} onChange={event => setEnhance(event.target.checked)} />{language === 'ru' ? 'Убрать шум и следы сжатия' : 'Remove noise and compression artifacts'}</label></>}
              {(tab === 'remove' || (tab === 'studio' && removeBackground)) && <div className="field"><label htmlFor="background-preset">{language === 'ru' ? 'Точность удаления фона' : 'Background removal'}</label><select id="background-preset" value={backgroundPreset} onChange={event => setBackgroundPreset(event.target.value)}><option value="fast">{language === 'ru' ? 'Быстро' : 'Fast'}</option><option value="quality">{language === 'ru' ? 'Точно' : 'Precise'}</option><option value="portrait">{language === 'ru' ? 'Портрет и волосы' : 'Portrait and hair'}</option></select></div>}
              {tab === 'studio' && <div className="field"><label htmlFor="background-color">{language === 'ru' ? 'Фон результата' : 'Output background'}</label><select id="background-color" value={background === 'transparent' ? 'transparent' : 'color'} onChange={event => setBackground(event.target.value === 'transparent' ? 'transparent' : '#ffffff')}><option value="transparent">{language === 'ru' ? 'Прозрачный' : 'Transparent'}</option><option value="color">{language === 'ru' ? 'Цвет' : 'Color'}</option></select>{background !== 'transparent' && <input type="color" aria-label={language === 'ru' ? 'Цвет фона' : 'Background color'} value={background} onChange={event => setBackground(event.target.value)} />}</div>}
              {operation === 'ocr' && <><div className="field"><label htmlFor="ocr-format">{copy.format}</label><select id="ocr-format" value={ocrFormat} onChange={event => setOcrFormat(event.target.value)}><option value="docx">Word (DOCX)</option><option value="txt">{language === 'ru' ? 'Текст (TXT)' : 'Text (TXT)'}</option><option value="pdf">{language === 'ru' ? 'PDF с поиском' : 'Searchable PDF'}</option></select></div><div className="field"><label htmlFor="ocr-language">{language === 'ru' ? 'Язык документа' : 'Document language'}</label><select id="ocr-language" value={ocrLanguage} onChange={event => setOcrLanguage(event.target.value)}><option value="rus+eng">Русский + English</option><option value="rus">Русский</option><option value="eng">English</option></select></div><p className="field-help">{language === 'ru' ? 'Сканы PDF и фотографии документов. До 50 страниц за запуск. Word сохраняет распознанный текст в простом редактируемом виде.' : 'Scanned PDFs and document photos. Up to 50 pages per job. Word uses a simple editable text layout.'}</p></>}

              {showsImageFormat && (
                <div className="field"><label><span className="label-with-hint">{copy.format}<Hint text={formatHint} below /></span></label><select value={format} onChange={(event) => setFormat(event.target.value)}>
                  {tab !== 'remove' && <option value="jpeg">JPG</option>}<option value="png">PNG</option><option value="webp">WebP</option>
                </select></div>
              )}
              {showsQuality && (
                <div className="field"><label><span className="label-with-hint">{copy.quality}<Hint text={qualityHint} /></span><output>{quality}%</output></label><input type="range" min="40" max="100" value={quality} aria-label={`${copy.quality}: ${quality}%`} title={qualityHint} onChange={(event) => setQuality(Number(event.target.value))} /></div>
              )}
              {((tab === 'convert' && mode === 'images') || tab === 'studio') && <div className="dimension-grid"><div className="field"><label><span className="label-with-hint">{copy.maxWidth}<Hint text={copy.dimensionsHint} /></span></label><input inputMode="numeric" value={maxWidth} onChange={(event) => setMaxWidth(event.target.value.replace(/\D/g, ''))} placeholder={copy.optional} /></div><div className="field"><label>{copy.maxHeight}</label><input inputMode="numeric" value={maxHeight} onChange={(event) => setMaxHeight(event.target.value.replace(/\D/g, ''))} placeholder={copy.optional} /></div></div>}
              {operation === 'pdf-split' && <><div className="field"><label>{copy.splitMode}</label><select value={splitMode} onChange={(event) => setSplitMode(event.target.value)}><option value="ranges">{copy.byRanges}</option><option value="each">{copy.eachPage}</option></select></div>{splitMode === 'ranges' && <div className="field"><label>{copy.ranges}</label><input value={ranges} onChange={(event) => setRanges(event.target.value)} placeholder={copy.rangesHint} /></div>}</>}
              {operation === 'pdf-split' && <small className="field-help">{copy.splitBatchHint}</small>}
              {operation === 'images-to-pdf' && <><div className="field"><label>{copy.pageSize}</label><select value={pageSize} onChange={(event) => setPageSize(event.target.value)}><option value="a4">{copy.a4}</option><option value="original">{copy.original}</option></select></div><div className="field"><label>{copy.orientation}</label><select value={orientation} onChange={(event) => setOrientation(event.target.value)}><option value="auto">{copy.auto}</option><option value="portrait">{copy.portrait}</option><option value="landscape">{copy.landscape}</option></select></div><div className="field"><label>{copy.margin}<output>{margin}</output></label><input type="range" min="0" max="30" value={margin} onChange={(event) => setMargin(Number(event.target.value))} /></div></>}
              {operation === 'pdf-to-images' && <div className="field"><label><span className="label-with-hint">{copy.dpi}<Hint text={dpiHint} /></span></label><div className="segmented"><button className={dpi === 150 ? 'active' : ''} onClick={() => setDpi(150)}>150 DPI</button><button className={dpi === 300 ? 'active' : ''} onClick={() => setDpi(300)}>300 DPI</button></div><small className="field-help">{copy.pdfBatchHint}</small></div>}
              {operation === 'excel-to-word' && <><div className="field"><label><span className="label-with-hint">{copy.csvDelimiter}<Hint text={copy.csvDelimiterHint} /></span></label><select value={csvDelimiter} aria-label={copy.csvDelimiter} onChange={(event) => setCsvDelimiter(event.target.value as CsvDelimiter)}><option value="auto">{copy.detectAutomatically}</option><option value="comma">{copy.comma}</option><option value="semicolon">{copy.semicolon}</option><option value="tab">{copy.tabDelimiter}</option><option value="pipe">{copy.pipe}</option></select></div><div className="field"><label><span className="label-with-hint">{copy.csvEncoding}<Hint text={copy.csvEncodingHint} /></span></label><select value={csvEncoding} aria-label={copy.csvEncoding} onChange={(event) => setCsvEncoding(event.target.value as CsvEncoding)}><option value="auto">{copy.detectAutomatically}</option><option value="utf-8">UTF-8</option><option value="windows-1251">Windows-1251</option></select></div></>}
              {tab === 'convert' && mode === 'documents' && operation !== 'ocr' && <div className="notice"><span>i</span><p>{documentActionHelp}<br /><small>{documentActionNotice}</small></p></div>}
              <button className="primary-button" onClick={() => void submit()} disabled={busy || files.length === 0} aria-busy={busy}><SparkIcon />{busy ? copy.processing : copy.process}</button>
            </div>
          </div>

          {waitUntil ? <div className="job-panel">
            <div className="job-copy">
              <strong role="status">{copy.capacityWait}{new Date(waitUntil).toLocaleTimeString(language)}</strong>
              <small>{copy.keepOpen}</small>
            </div>
            <button className="cancel-button" onClick={() => uploads.current[tab]?.abort()}>{copy.cancel}</button>
          </div> : (isSubmittingHere || visibleBusy || visibleJob || localizedError) && <div className={`job-panel ${visibleJob?.status === 'succeeded' ? 'success' : localizedError && !reconnecting ? 'failure' : ''}`}>
            {localizedError ? <><span className="status-icon">!</span><div><strong>{reconnecting ? copy.reconnecting : copy.failed}</strong><p>{reconnecting ? copy.retryStatus : localizedError}</p></div><div className="job-actions">{visibleTrackedJob && isRunning(visibleJob) ? <button className="cancel-button" onClick={() => void cancel()} disabled={cancelling}>{cancelling ? copy.cancelling : copy.cancel}</button> : null}</div></> : <><span className="status-icon">{visibleJob?.status === 'succeeded' ? '✓' : '···'}</span><div className="job-copy">
              <strong role="status" className={queueStatus && !cancelling ? 'queue-status' : undefined}>{jobTitle}</strong>
              <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent}><span style={{ width: `${progressPercent}%` }} /></div>{progressMeta && <small className="progress-meta">{progressMeta}</small>}{visibleTrackedJob && !isSubmittingHere && <small>{visibleTrackedJob.receipt ? copy.canClose : copy.noStorage}</small>}{visibleJob?.resultName && <small>{visibleJob.resultName}</small>}{localizedWarnings.length > 0 && <div className="job-warnings" role="status" aria-label={copy.warningsTitle}><small className="job-warnings-title">{copy.warningsTitle}</small><ul>{localizedWarnings.map((warning, index) => <li key={`${warning}-${index}`}><span aria-hidden="true">!</span>{warning}</li>)}</ul></div>}</div><div className="job-actions">{visibleJob?.status === 'succeeded' ? <button className="download-button is-ready" onClick={() => void download()}>{copy.download} ↓</button> : visibleTrackedJob ? <button className="cancel-button" onClick={() => void cancel()} disabled={cancelling}>{cancelling ? copy.cancelling : copy.cancel}</button> : null}</div></>}
          </div>}

          {originalUrl && visibleTrackedJob?.resultUrl && <ImageComparison before={originalUrl} after={visibleTrackedJob.resultUrl} language={language} />}
          {!originalUrl && visibleTrackedJob?.resultUrl && <div className="result-preview"><ZoomPane label={copy.resultPreview} src={visibleTrackedJob.resultUrl} checkerboard copy={copy} /></div>}

        </section>

        <div className="privacy-note">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 2 4 5v6c0 5 4 9 8 11 4-2 8-6 8-11V5zM8.5 12l2.5 2.5 5-5" />
          </svg>
          <p>{copy.privacy}</p>
        </div></>}
      </main>

      <footer><span>© {new Date().getFullYear()} GPTHub Tools</span><div><a href="https://github.com/nitrodzen/gpthub-tools/blob/main/docs/IMAGE_LAB.md" target="_blank" rel="noreferrer">{language === 'ru' ? 'Модели и авторы' : 'Models and credits'}</a><a href="mailto:support@gpthub.ru?subject=GPTHub%20Tools">{copy.support}</a><a href="https://github.com/nitrodzen/gpthub-tools" target="_blank" rel="noreferrer">{copy.github} ↗</a></div></footer>
    </div>
  )
}
