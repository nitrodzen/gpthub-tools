import { submitWhenReady } from './batches'
import { useEffect, useRef, useState } from 'react'
import { cancelJob, fetchResult, getJob, type Job, type JobCapability } from './api'
import { queueLabel, type Language } from './i18n'

export const imageModels = [
  { id: 'standard', ru: 'Универсальный', en: 'General', ruHint: 'Текущий Real-ESRGAN · быстро', enHint: 'Original Real-ESRGAN · fast' },
  { id: 'photo', ru: 'Фото 2×', en: 'Photo 2×', ruHint: 'RealPLKSR · фото, шум и следы JPEG', enHint: 'RealPLKSR · photos, noise and JPEG artifacts' },
  { id: 'web-photo', ru: 'Фото из интернета', en: 'Web photos', ruHint: 'ATD · сжатые фото · медленнее', enHint: 'ATD · compressed photos · slower' },
  { id: 'detail', ru: 'Детали', en: 'Detail', ruHint: 'Real-HAT-GAN · выраженная резкость · медленнее', enHint: 'Real-HAT-GAN · pronounced sharpness · slower' },
  { id: 'illustration', ru: 'Иллюстрации и аниме', en: 'Illustrations and anime', ruHint: 'Real-ESRGAN Anime · быстро', enHint: 'Real-ESRGAN Anime · fast' },
]

export function ModelPicker({ model, onChange, language }: { model: string; onChange: (model: string) => void; language: Language }) {
  const selected = imageModels.find(item => item.id === model) || imageModels[0]
  return <div className="field"><label htmlFor="image-model">{language === 'ru' ? 'Режим обработки' : 'Processing mode'}</label>
    <select id="image-model" value={model} onChange={event => onChange(event.target.value)}>{imageModels.map(item => <option key={item.id} value={item.id}>{item[language]}</option>)}</select>
    <small className="field-help">{language === 'ru' ? selected.ruHint : selected.enHint}</small>
  </div>
}

export function ImageComparison({ before, after, language }: { before: string; after: string; language: Language }) {
  const [split, setSplit] = useState(50)
  const [zoom, setZoom] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const drag = useRef<{ kind: 'split' | 'pan'; x: number; y: number; ox: number; oy: number } | null>(null)
  useEffect(() => { setSplit(50); setZoom(1); setOffset({ x: 0, y: 0 }) }, [before, after])
  const transform = `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`
  return <section className="image-comparison" aria-label={language === 'ru' ? 'Сравнение до и после' : 'Before and after comparison'}>
    <div className="comparison-head"><strong>{language === 'ru' ? 'До / после' : 'Before / after'}</strong><label>{language === 'ru' ? 'Увеличение' : 'Zoom'} <select aria-label={language === 'ru' ? 'Увеличение сравнения' : 'Comparison zoom'} value={zoom} onChange={event => { setZoom(Number(event.target.value)); setOffset({ x: 0, y: 0 }) }}><option value={1}>1×</option><option value={2}>2×</option><option value={4}>4×</option></select></label></div>
    <div className={`comparison-stage${zoom > 1 ? ' is-zoomed' : ''}`} style={{ touchAction: 'none' }}
      onPointerDown={event => { if (event.button !== 0) return; const kind = zoom <= 1 || (event.target as HTMLElement).closest('.comparison-divider') ? 'split' : 'pan'; drag.current = { kind, x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y }; event.currentTarget.setPointerCapture?.(event.pointerId); if (kind === 'split') { const r = event.currentTarget.getBoundingClientRect(); setSplit(Math.max(0, Math.min(100, (event.clientX - r.left) / r.width * 100))) } }}
      onPointerMove={event => { const d = drag.current; if (!d) return; const r = event.currentTarget.getBoundingClientRect(); if (d.kind === 'split') { setSplit(Math.max(0, Math.min(100, (event.clientX - r.left) / r.width * 100))); return } const mx = r.width * (zoom - 1) / 2; const my = r.height * (zoom - 1) / 2; setOffset({ x: Math.max(-mx, Math.min(mx, d.ox + event.clientX - d.x)), y: Math.max(-my, Math.min(my, d.oy + event.clientY - d.y)) }) }}
      onPointerUp={() => { drag.current = null }} onPointerCancel={() => { drag.current = null }}>
      <div className="comparison-layer" style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}><img src={before} alt={language === 'ru' ? 'До' : 'Before'} style={{ transform }} draggable={false} /></div>
      <div className="comparison-layer" style={{ clipPath: `inset(0 0 0 ${split}%)` }}><img src={after} alt={language === 'ru' ? 'После' : 'After'} style={{ transform }} draggable={false} /></div>
      <span className="comparison-divider" style={{ left: `${split}%` }} aria-hidden="true"><span>↔</span></span>
      {split > 5 && <span className="comparison-caption">{language === 'ru' ? 'До' : 'Before'}</span>}{split < 95 && <span className="comparison-caption right">{language === 'ru' ? 'После' : 'After'}</span>}
    </div>
    <input type="range" min={0} max={100} value={split} onChange={event => setSplit(Number(event.target.value))} aria-label={language === 'ru' ? 'Граница до и после' : 'Before and after boundary'} />
    <div className="comparison-views"><button type="button" onClick={() => setSplit(100)} aria-pressed={split === 100}>{language === 'ru' ? 'Только до' : 'Before only'}</button><button type="button" onClick={() => setSplit(50)} aria-pressed={split === 50}>{language === 'ru' ? 'Сравнить' : 'Compare'}</button><button type="button" onClick={() => setSplit(0)} aria-pressed={split === 0}>{language === 'ru' ? 'Только после' : 'After only'}</button></div>
    <small className="field-help">{language === 'ru' ? 'Двигайте границу. При увеличении можно перетаскивать изображение.' : 'Move the boundary. Drag the image when zoomed in.'}</small>
  </section>
}

export function ModelExplorer({ file, model, scale, strength, faceRestoration = 0, language }: { file?: File; model: string; scale: number; strength: number; faceRestoration?: number; language: Language }) {
  const [sourceUrl, setSourceUrl] = useState('')
  const [crop, setCrop] = useState({ x: .5, y: .5 })
  const [cache, setCache] = useState<Record<string, { url: string; before: string; seconds: number; noFace: boolean }>>({})
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const generation = useRef(0)
  const urls = useRef<string[]>([])
  const active = useRef<JobCapability | null>(null)
  const pending = useRef<AbortController | null>(null)
  const [waiting, setWaiting] = useState(false)
  const [queuedJob, setQueuedJob] = useState<Job | null>(null)
  const runningRef = useRef(false)
  const key = `${model}:${scale}:${strength}:${faceRestoration}`
  const selected = cache[key]
  useEffect(() => {
    if (!file) return
    const url = URL.createObjectURL(file); setSourceUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [file])
  useEffect(() => {
    generation.current++
    setQueuedJob(null); setWaiting(false); setCache({}); setError(''); setRunning(false); runningRef.current = false
    urls.current.forEach(URL.revokeObjectURL); urls.current = []
    if (active.current) void cancelJob(active.current).catch(() => undefined)
    active.current = null
    return () => { generation.current++; pending.current?.abort(); urls.current.forEach(URL.revokeObjectURL); if (active.current) void cancelJob(active.current).catch(() => undefined) }
  }, [file, crop.x, crop.y])
  const preview = async () => {
    if (!file || runningRef.current || cache[key]) return
    const current = generation.current
    runningRef.current = true; setRunning(true); setError('')
    const controller = new AbortController()
    pending.current = controller
    let capability: JobCapability | undefined
    try {
      const bitmap = await createImageBitmap(file)
      const ratio = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height))
      const width = faceRestoration ? Math.max(1, Math.round(bitmap.width * ratio)) : Math.min(160, bitmap.width)
      const height = faceRestoration ? Math.max(1, Math.round(bitmap.height * ratio)) : Math.min(160, bitmap.height)
      const x = Math.max(0, Math.min(bitmap.width - width, Math.round(crop.x * bitmap.width - width / 2)))
      const y = Math.max(0, Math.min(bitmap.height - height, Math.round(crop.y * bitmap.height - height / 2)))
      const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height
      if (faceRestoration) canvas.getContext('2d')!.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height, 0, 0, width, height)
      else canvas.getContext('2d')!.drawImage(bitmap, x, y, width, height, 0, 0, width, height)
      bitmap.close()
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('Preview unavailable')), 'image/png'))
      capability = await submitWhenReady('upscale-preview', [new File([blob], 'preview.png', { type: 'image/png' })], { model, scale, strength, faceRestoration, format: 'png' }, controller.signal,
        until => { if (current === generation.current) setWaiting(Boolean(until)) })
      if (!capability) return
      const started = Date.now()
      if (current !== generation.current) { await cancelJob(capability); return }
      active.current = capability
      while (current === generation.current) {
        const job = await getJob(capability, controller.signal)
        if (current !== generation.current) return
        setQueuedJob(job.status === 'queued' ? job : null)
        if (job.status === 'failed' || job.status === 'cancelled') throw new Error(job.error?.code || 'Preview failed')
        if (job.status === 'succeeded') {
          const result = await fetchResult(capability, controller.signal)
          if (current !== generation.current) return
          const url = URL.createObjectURL(result), before = URL.createObjectURL(blob)
          urls.current.push(url, before)
          setCache(previous => ({ ...previous, [key]: { url, before, seconds: Math.round((Date.now() - started) / 1000), noFace: Boolean(job.warnings?.some(warning => warning.code === 'FACE_NOT_FOUND')) } }))
          return
        }
        await new Promise(resolve => window.setTimeout(resolve, 900))
      }

    } catch {
      if (current === generation.current) setError(language === 'ru' ? 'Не удалось получить пробу. Попробуйте ещё раз; для HEIC можно сначала использовать конвертер.' : 'Preview failed. Try again; HEIC may need conversion first.')
    } finally {
      if (capability) void cancelJob(capability).catch(() => undefined)
      if (current === generation.current) { active.current = null; setQueuedJob(null); setWaiting(false); setRunning(false); runningRef.current = false }
    }
  }
  if (!file || scale === 1) return null
  const queueStatus = queueLabel(queuedJob, language)
  const ru = language === 'ru'
  const previewLabel = waiting ? (ru ? 'Ждём свободное место…' : 'Waiting for capacity…')
    : running ? (ru ? 'Готовим пробу…' : 'Preparing preview…')
    : selected ? (ru ? `Готово за ${selected.seconds} сек` : `Ready in ${selected.seconds} sec`)
    : (ru ? 'Проба выбранного режима' : 'Preview selected mode')
  return <section className="model-explorer">
    <strong>{faceRestoration ? (language === 'ru' ? 'Проба дорисовки лица' : 'Preview face reconstruction') : (language === 'ru' ? 'Попробовать на фрагменте' : 'Try a small crop')}</strong>
    <p className="field-help">{faceRestoration ? (language === 'ru' ? 'Проба на уменьшенном фото целиком, чтобы лицо не обрезалось. На полном размере детали могут отличаться.' : 'Uses a small version of the whole photo to keep faces intact. Full-size details may differ.') : (language === 'ru' ? 'Нажмите на нужную область фото, выберите режим и сделайте пробу. Готовые варианты переключаются без повторной обработки.' : 'Click an area of the photo, choose a mode and preview it. Completed previews switch instantly.')}</p>
    {sourceUrl && <div className="crop-selector"><img src={sourceUrl} alt={language === 'ru' ? 'Выбрать фрагмент' : 'Choose a crop'} onClick={event => { if (running || faceRestoration) return; const r = event.currentTarget.getBoundingClientRect(); setCrop({ x: (event.clientX - r.left) / r.width, y: (event.clientY - r.top) / r.height }) }} />{!faceRestoration && <span style={{ left: `${crop.x * 100}%`, top: `${crop.y * 100}%` }}>+</span>}</div>}
    <button className={queueStatus ? 'preview-button queue-status' : 'preview-button'} aria-live="polite"
      disabled={running || Boolean(selected)} onClick={() => void preview()}>
      {queueStatus ?? previewLabel}
    </button>
    {error && <p role="alert">{error}</p>}
    {selected?.noFace && <p className="field-help" role="status">{language === 'ru' ? 'На пробе лицо не распознано: показано улучшение без дорисовки лица. Попробуйте полный размер.' : 'No face detected in this preview: showing enhancement without face reconstruction. Try the full image.'}</p>}
    {selected && <ImageComparison before={selected.before} after={selected.url} language={language} />}
  </section>
}
