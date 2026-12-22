import type { Output, Queue } from './batches'

// Limit temporary allocations when joining results. Individual parts remain
// downloadable without copying their contents into JavaScript memory.
export const JOIN_LIMIT = 128 * 1024 * 1024

export function isPdfQueue(operation: Queue['operation']) {
  return operation === 'pdf-merge' || operation === 'images-to-pdf'
}

export async function combine(outputs: Output[], pdf: boolean): Promise<Output> {
  if (outputs.reduce((total, output) => total + output.blob.size, 0) > JOIN_LIMIT) throw new RangeError()
  if (pdf) {
    const { PDFDocument } = await import('pdf-lib')
    const result = await PDFDocument.create()
    for (const { blob } of outputs) {
      const part = await PDFDocument.load(await blob.arrayBuffer())
      const pages = await result.copyPages(part, part.getPageIndices())
      pages.forEach(page => result.addPage(page))
    }
    const buffer = new Uint8Array(await result.save())
    return { blob: new Blob([buffer], { type: 'application/pdf' }), name: 'merged.pdf' }
  }
  const { unzipSync, zipSync } = await import('fflate')
  const entries: Record<string, Uint8Array> = {}
  let total = 0
  for (const [index, { blob, name }] of outputs.entries()) {
    const bytes = new Uint8Array(await blob.arrayBuffer())
    const folder = 'part-' + String(index + 1).padStart(3, '0')
    const files = name.endsWith('.zip') ? unzipSync(bytes, {
      filter(file) {
        total += file.originalSize
        if (total > JOIN_LIMIT) throw new RangeError()
        return true
      },
    }) : { [name]: bytes }
    for (const [file, content] of Object.entries(files)) {
      if (/[\\/]/.test(file) || file === '..' || file === '.') throw new Error('Invalid entry')
      entries[folder + '/' + file] = content
    }
  }
  const buffer = new Uint8Array(zipSync(entries, { level: 0 }))
  return { blob: new Blob([buffer], { type: 'application/zip' }), name: 'results.zip' }
}
