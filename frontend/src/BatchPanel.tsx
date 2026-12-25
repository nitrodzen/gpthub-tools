import { useState } from 'react'
import { canLeave, running, type Output, type Queue } from './batches'
import { combine, isPdfQueue, JOIN_LIMIT } from './combine'
import { getCopy, queueLabel, type Language } from './i18n'

export function save({ blob, name }: Output) {
  const url = URL.createObjectURL(blob)
  saveUrl(url, name)
  window.setTimeout(() => URL.revokeObjectURL(url), 30000)
}

export function saveUrl(url: string, name: string) {
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.click()
}

type Props = {
  queue: Queue
  language: Language
  stop: () => void
  retry: () => void
}

export function BatchPanel({ queue, language, stop, retry }: Props) {
  const [joining, setJoining] = useState(false)
  const [joinError, setJoinError] = useState(false)
  const ru = language === 'ru'
  const copy = getCopy(language)
  const { phase, current, parts } = queue
  const active = running(queue)
  const pdf = isPdfQueue(queue.operation)
  const outputs = parts.flatMap(part => part.result ? [part.result] : [])
  const total = parts.reduce((sum, part) => sum + part.files.length, 0)
  const count = parts.reduce((sum, part) => sum + (part.result ? part.files.length : 0), 0)
  const tooLarge = outputs.reduce((sum, out) => sum + out.blob.size, 0) > JOIN_LIMIT
  const time = new Date(queue.resumeAt || 0).toLocaleTimeString(ru ? 'ru' : 'en')
  const queueStatus = phase === 'process' ? queueLabel(parts[current]?.job, language) : null
  const label = {
    upload: copy.uploading,
    process: queueStatus ?? (parts[current]?.job?.status === 'running' ? copy.running : copy.checkingStatus),
    download: ru ? 'Получаем результат' : 'Fetching result',
    wait: copy.capacityWait + time,
    failed: ru ? 'Не все партии обработаны' : 'Some batches failed',
    stopped: ru ? 'Очередь остановлена' : 'Queue stopped',
    done: copy.ready,
  }[phase]

  async function downloadAll() {
    setJoining(true)
    try {
      save(await combine(outputs, pdf))
    } catch {
      setJoinError(true)
    } finally {
      setJoining(false)
    }
  }

  return <section className="batch-panel">
    <div className="job-panel">
      <div className="job-copy">
        <strong role="status" className={queueStatus ? 'queue-status' : undefined}>{active && (ru ? 'Партия ' : 'Batch ') + (current + 1) + ' / ' + parts.length + ' · '}{label}</strong>
        <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={count}>
          <span style={{ width: (100 * count / total) + '%' }} />
        </div>
        <small>{ru ? 'Обработано файлов' : 'Files processed'} · {count} / {total}</small>
      </div>
      {active ? <button className="cancel-button" onClick={stop}>{ru ? 'Остановить очередь' : 'Stop queue'}</button>
        : phase !== 'done' ? <button className="cancel-button" onClick={retry}>{ru ? 'Продолжить' : 'Resume'}</button>
        : !tooLarge && !joinError && <button className="download-button is-ready" disabled={joining} onClick={downloadAll}>
          {joining ? (ru ? 'Собираем…' : 'Combining…') : pdf ? (ru ? 'Скачать один PDF' : 'Download one PDF') : (ru ? 'Скачать всё в ZIP' : 'Download all as ZIP')} ↓
        </button>}
    </div>
    <div className="batch-list">
      {active && !canLeave(queue) && <small>{copy.keepOpen}</small>}
      {canLeave(queue) && <small>{copy.canClose}</small>}
      {!active && phase === 'done' && !canLeave(queue) && <small>{copy.noStorage}</small>}
      {phase === 'done' && (tooLarge || joinError) && <small>{ru ? 'Скачайте результат по частям. Объединение в браузере недоступно для этих файлов.' : 'Download the parts individually. These results cannot be combined in this browser.'}</small>}
      {parts.map(({ files, first, job, result, error }, index) => {
        const details = job?.error?.details
        const failure = details?.pdfIndex && details.pageCount
          ? copy.invalidPdfRange.replace('{index}', String(first + details.pdfIndex - 1)).replace('{pages}', String(details.pageCount))
          : error?.code === 'CANCEL_FAILED' ? copy.cancelFailed : copy.errors[error?.code || ''] || error?.message
        return <div key={first} className="batch-row">
          <span>{ru ? 'Файлы ' : 'Files '}{first}–{first + files.length - 1}</span>
          {result ? <button className="text-button" onClick={() => save({ ...result, name: 'part-' + (index + 1) + '-' + result.name })}>{copy.download} ↓</button>
            : failure ? <span className="batch-failure">{failure}</span>
            : active && index === current ? '•••' : '—'}
          {job?.warnings?.map((warning, i) => <small key={i}>{copy.warnings[warning.code] || warning.message}</small>)}
        </div>
      })}
    </div>
  </section>
}
