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

function formatSize(bytes: number): string {
  return `${(bytes / 1000).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kB`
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
  const total = {
    label: `Total, ${all.length} file${all.length === 1
      ? ''
      : 's'}`,
    size: formatSize(all.reduce((sum, file) => sum + file.bytes, 0)),
    // What isn't compressed is downloaded at its full size
    gzip: compressed
      ? formatSize(all.reduce((sum, file) => sum + (file.gzipBytes ?? file.bytes), 0))
      : undefined,
  }
  const rows = publicFiles.map(({ file, bytes, gzipBytes }) => ({
    file,
    size: formatSize(bytes),
    gzip: gzipBytes === undefined
      ? undefined
      : formatSize(gzipBytes),
  }))

  const prefix = `${outDir}/`
  const nameWidth = Math.max(total.label.length, ...rows.map(row => prefix.length + row.file.length))
  const sizeWidth = Math.max(total.size.length, ...rows.map(row => row.size.length))
  const gzipWidth = Math.max(total.gzip?.length ?? 0, ...rows.map(row => row.gzip?.length ?? 0))
  const sizes = (size: string, gzip: string | undefined) => {
    const column = gzip === undefined
      ? ''
      : ` │ gzip: ${gzip.padStart(gzipWidth)}`
    return `${size.padStart(sizeWidth)}${column}`
  }

  return [
    ...(rows.length
      ? ['[mavonengine] From the public directory:']
      : []),
    ...rows.map(({ file, size, gzip }) =>
      `${styleText('dim', prefix)}${styleText('green', file.padEnd(nameWidth - prefix.length))}  ${styleText('dim', sizes(size, gzip))}`),
    styleText('bold', `${total.label.padEnd(nameWidth)}  ${sizes(total.size, total.gzip)}`),
  ].join('\n')
}
