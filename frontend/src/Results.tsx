import { useEffect, useRef, useState } from 'react'
import { fetchResult, getJob, type Job, type Operation } from './api'
import { combine, isPdfQueue, JOIN_LIMIT } from './combine'
import { getCopy, queueLabel, type Language } from './i18n'
import { forget, receipts, recordStatus, RESULTS_CHANGED, type Receipt } from './resultHistory'
import { save } from './BatchPanel'

function title(op: Operation, language: Language) {
  const copy = getCopy(language)
  const ru = language === 'ru'
  return ({
    'image-convert': ru ? 'Конвертация изображений' : 'Image conversion',
    'document-convert': 'Word ↔ PDF',
    'word-to-excel': copy.wordToExcel,
    'excel-to-word': copy.excelToWord,
    'pdf-merge': copy.merge,
    'pdf-split': copy.split,
    'pdf-to-images': copy.pdfToImages,
    'images-to-pdf': copy.imagesToPdf,
    'ocr': ru ? 'Распознавание текста' : 'Text recognition',
    'image-enhance': ru ? 'Улучшение фото' : 'Photo enhancement',
    'image-pipeline': ru ? 'Комбо-обработка' : 'Combo processing',
    'upscale': copy.upscaleTitle,
    'upscale-preview': copy.upscaleTitle,
    'remove-background': copy.removeTitle,
  })[op]
}

function ResultGroup({ parts, jobs, language }: {
  parts: Receipt[]
  jobs: Record<string, Job>
  language: Language
}) {
  const ru = language === 'ru'
  const first = parts[0]
  const pdf = isPdfQueue(first.operation)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const complete = parts.reduce((n, item) => n + item.count, 0) === first.total
  const ready = complete && parts.every(item => jobs[item.capability.jobId]?.status === 'succeeded')
  const time = (date: number | string) => new Date(date).toLocaleString(language === 'ru' ? 'ru-RU' : 'en-GB', {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  })

  async function download(items: Receipt[]) {
    setSaving(true)
    setError('')
    let current: Receipt | undefined
    try {
      const outputs = []
      let size = 0
      for (const item of items) {
        current = item
        const blob = await fetchResult(item.capability)
        size += blob.size
        if (items.length > 1 && size > JOIN_LIMIT) throw new RangeError()
        const name = jobs[item.capability.jobId].resultName || 'result'
        outputs.push({ blob, name })
      }
      save(items.length === 1 ? outputs[0] : await combine(outputs, pdf))
    } catch (caught) {
      if ((caught as { code?: string }).code === 'JOB_NOT_FOUND' && current) forget(current)
      setError(items.length > 1
        ? (ru ? 'Не удалось объединить результаты. Скачайте их по частям.' : 'Download the results separately.')
        : (ru ? 'Скачивание не удалось. Обновите список и попробуйте ещё раз.' : 'Download failed. Refresh the list and try again.'))
    } finally { setSaving(false) }
  }

  return <article className="receipt">
    <div className="receipt-head">
      <strong>{title(first.operation, language)}</strong>
      <small>{time(first.created)} · {ru ? 'Файлов' : 'Files'} {first.total}</small>
    </div>
    {!complete && <p>{ru ? 'Доступна часть задания. Остальные файлы ещё не загружены или срок хранения истёк.' : 'Partial job. Some files have not been uploaded or have expired.'}</p>}
    {parts.map(item => {
      const job = jobs[item.capability.jobId]
      const queueStatus = queueLabel(job, language)
      const done = job?.status === 'succeeded'
      const failed = job?.status === 'failed'
      return <div key={item.capability.jobId} className="receipt-part">
        <div>
          <span className={queueStatus ? 'queue-status' : undefined}>
            {first.total > item.count && item.first + '–' + (item.first + item.count - 1) + ' · '}
            {queueStatus || job?.resultName || (failed ? (ru ? 'Ошибка обработки' : 'Processing failed') : job?.status === 'running' ? getCopy(language).running : (ru ? 'Проверяем…' : 'Checking…'))}
          </span>
          {done && <small>{ru ? 'Доступно до ' : 'Available until '}{time(job.expiresAt)}</small>}
          {failed && <small>{getCopy(language).errors[job.error?.code || ''] || job.error?.message}</small>}
        </div>
        {done && <button className="text-button" disabled={saving} onClick={() => void download([item])}>{ru ? 'Скачать' : 'Download'} ↓</button>}
      </div>
    })}
    {ready && parts.length > 1 && <button className="download-button" disabled={saving} onClick={() => void download(parts)}>
      {pdf ? (ru ? 'Скачать один PDF' : 'Download one PDF') : (ru ? 'Скачать всё в ZIP' : 'Download all as ZIP')} ↓
    </button>}
    {saving && <p role="status">{ru ? 'Готовим файл…' : 'Preparing file…'}</p>}
    {error && <p role="alert">{error}</p>}
  </article>
}

export function Results({ language }: { language: Language }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState(receipts)
  const [jobs, setJobs] = useState<Record<string, Job>>({})
  const [unavailable, setUnavailable] = useState(false)
  const ru = language === 'ru'
  const label = ru ? 'Мои результаты' : 'My results'
  const groups = new Map<string, Receipt[]>()
  for (const item of items) {
    if (!groups.has(item.group)) groups.set(item.group, [])
    groups.get(item.group)!.push(item)
  }

  useEffect(() => {
    const refresh = () => setItems(receipts())
    const handleStorage = (event: StorageEvent) => {
      if (!event.key || event.key.startsWith('gpthub-result-v1:')) refresh()
    }
    window.addEventListener(RESULTS_CHANGED, refresh)
    window.addEventListener('storage', handleStorage)
    const timer = window.setInterval(refresh, 30000)
    return () => {
      window.removeEventListener(RESULTS_CHANGED, refresh)
      window.removeEventListener('storage', handleStorage)
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: number
    const checked = new Set<string>()
    async function refresh() {
      let failed = false
      const pending = receipts().filter(item => !checked.has(item.capability.jobId))
      // Check two at a time, newest first. Keep a gap between pairs to avoid
      // flooding the API when reopening a large batch.
      for (let i = 0; i < pending.length && !signal.aborted; i += 2) {
        if (i) await new Promise(resolve => window.setTimeout(resolve, 300))
        if (signal.aborted) return
        await Promise.all(pending.slice(i, i + 2).map(async item => {
          const id = item.capability.jobId
          try {
            const job = await getJob(item.capability, signal)
            if (signal.aborted) return
            if (job.status === 'succeeded' || job.status === 'failed') checked.add(id)
            recordStatus(item, job)
            setJobs(previous => ({ ...previous, [id]: job }))
          } catch (caught) {
            if (signal.aborted) return
            if (['JOB_NOT_FOUND', 'FORBIDDEN'].includes((caught as { code?: string }).code || '')) forget(item)
            else failed = true
          }
        }))
      }
      if (!signal.aborted) {
        setUnavailable(failed)
        setItems(receipts())
        timer = window.setTimeout(refresh, 4500)
      }
    }
    void refresh()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [open])

  return <>
    <button className="results-trigger" aria-haspopup="dialog" aria-label={label} title={label} onClick={() => {
      setItems(receipts())
      setJobs({})
      setOpen(true)
      dialog.current?.showModal()
    }}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>
      <span>{label}</span>{groups.size > 0 && <b>{groups.size}</b>}
    </button>
    <dialog className="results-dialog" ref={dialog} onClose={() => setOpen(false)} aria-labelledby="results-title">
      {open && <>
        <div className="results-head"><h2 id="results-title">{label}</h2>
          <button className="icon-button" aria-label={ru ? 'Закрыть' : 'Close'} onClick={() => dialog.current?.close()}>×</button>
        </div>
        <p>{ru ? 'Задания из этого браузера. Каждую часть можно скачать в течение 24 часов после её обработки.' : 'Jobs from this browser. Download each part within 24 hours of completion.'}</p>
        {unavailable && <p role="alert">{ru ? 'Не удалось проверить часть заданий. Повторяем автоматически.' : 'Some jobs could not be checked. Retrying automatically.'}</p>}
        {!groups.size && <div className="results-empty">{ru ? 'Пока нет доступных заданий' : 'No recent jobs'}</div>}
        {Array.from(groups, ([id, parts]) => <ResultGroup key={id} parts={parts} jobs={jobs} language={language} />)}
      </>}
    </dialog>
  </>
}
