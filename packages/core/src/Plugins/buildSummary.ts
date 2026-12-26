import { readdirSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify, styleText } from 'node:util'
import { gzip } from 'node:zlib'

const gzipAsync = promisify(gzip)

/** Files a web server usually compresses. Models, textures and audio already are, gzip gains next to nothing on them */
const COMPRESSIBLE_RE = /\.(?:html|[cm]?js|css|json|gltf|svg|wasm|txt|xml|glsl|ttf|otf)$/i
/** Only downloaded with the browser's dev tools open */
const SOURCE_MAP_RE = /\.map$/i

export interface ServedFile {
  /** Path below the site's root, with `/` */
  file: string
  bytes: number
  /** Only for files a web server usually compresses, and when compressed sizes are reported */
  gzipBytes?: number
}

/** Every file below `dir`, relative to it with `/`, following symlinks like Vite does when it copies `public/` */
export function listFiles(dir: string, prefix = ''): string[] {
  return readdirSync(join(dir, prefix)).flatMap((name) => {
    const file = `${prefix}${name}`
    return statSync(join(dir, file)).isDirectory()
      ? listFiles(dir, `${file}/`)
      : [file]
  })
}

/** Sizes of `files` in `dir`, smallest first like in Vite's summary. Source maps are left out */
export async function measureFiles(dir: string, files: string[], compressed: boolean): Promise<ServedFile[]> {
  const measured: ServedFile[] = []
  // One at a time: a game's assets can be too big to hold in memory all at once
  for (const file of files) {
    if (SOURCE_MAP_RE.test(file))
      continue
    const path = join(dir, file)
    const served: ServedFile = { file, bytes: statSync(path).size }
    if (compressed && COMPRESSIBLE_RE.test(file))
      served.gzipBytes = (await gzipAsync(await readFile(path))).length
    measured.push(served)
  }
  return measured.sort((a, b) => a.bytes - b.bytes)
}

const formatNumber = (value: number) => value.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** Sizes as an aligned column, in kB like Vite's, with MB behind those of 1 MB or more: `1,792.84 kB (1.79 MB)` */
function formatSizes(sizes: (number | undefined)[]): string[] {
  const kilobytes = sizes.map(bytes => bytes === undefined
    ? ''
    : `${formatNumber(bytes / 1000)} kB`)
  const megabytes = sizes.map(bytes => bytes === undefined || bytes < 1_000_000
    ? ''
    : ` (${formatNumber(bytes / 1_000_000)} MB)`)
  const kilobytesWidth = Math.max(...kilobytes.map(text => text.length))
  const megabytesWidth = Math.max(...megabytes.map(text => text.length))
  return sizes.map((_, i) => kilobytes[i].padStart(kilobytesWidth) + megabytes[i].padEnd(megabytesWidth))
}

/**
 * The summary printed below Vite's own: the files from `public/`, which Vite's leaves out, and the total of
 * everything a client can download. Which of it a client does download depends on what the game loads.
 */
export function formatBuildSummary(publicFiles: ServedFile[], bundled: ServedFile[], outDir: string, compressed: boolean): string {
  const all = [
    ...publicFiles,
    ...bundled,
  ]
  const totalLabel = `Total, ${all.length} file${all.length === 1
    ? ''
    : 's'}`
  const totalBytes = all.reduce((sum, file) => sum + file.bytes, 0)
  // What isn't compressed is downloaded at its full size
  const totalGzipBytes = compressed
    ? all.reduce((sum, file) => sum + (file.gzipBytes ?? file.bytes), 0)
    : undefined

  // The total is the last row of both columns
  const sizes = formatSizes([
    ...publicFiles.map(file => file.bytes),
    totalBytes,
  ])
  const gzipBytes = [
    ...publicFiles.map(file => file.gzipBytes),
    totalGzipBytes,
  ]
  const gzipSizes = formatSizes(gzipBytes)
  const columns = sizes.map((size, i) => (gzipBytes[i] === undefined
    ? size
    : `${size} │ gzip: ${gzipSizes[i]}`).trimEnd())

  const prefix = `${outDir}/`
  const nameWidth = Math.max(totalLabel.length, ...publicFiles.map(({ file }) => prefix.length + file.length))

  return [
    ...(publicFiles.length
      ? ['[mavonengine] From the public directory:']
      : []),
    ...publicFiles.map(({ file }, i) =>
      `${styleText('dim', prefix)}${styleText('green', file.padEnd(nameWidth - prefix.length))}  ${styleText('dim', columns[i])}`),
    styleText('bold', `${totalLabel.padEnd(nameWidth)}  ${columns[publicFiles.length]}`),
  ].join('\n')
}
