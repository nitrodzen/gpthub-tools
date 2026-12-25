import { readdir, readFile, writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'

// Generate compressed siblings only for public hashed assets. Keep originals
// for clients without gzip and let nginx negotiate the representation.
const assets = new URL('./dist/assets/', import.meta.url)
for (const name of await readdir(assets)) {
  if (!/\.(?:js|css|svg)$/.test(name)) continue
  const data = await readFile(new URL(name, assets))
  if (data.length < 1024) continue
  await writeFile(new URL(name + '.gz', assets), gzipSync(data, { level: 9 }))
}
