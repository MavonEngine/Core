import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readZipEntry, zipEntries, ZipError } from '../src/unzip'
import { makeZip } from './zip'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function write(bytes: Uint8Array): string {
  const dir = mkdtempSync(join(tmpdir(), 'mavonengine-unzip-'))
  dirs.push(dir)
  const file = join(dir, 'a.zip')
  writeFileSync(file, bytes)
  return file
}

describe('unzip', () => {
  it('reads deflated and stored entries', () => {
    for (const store of [false, true]) {
      const file = write(makeZip({ 'a.txt': 'hello hello hello', 'dir/b.txt': 'b' }, store))
      const entries = zipEntries(file)
      expect(entries.map(entry => entry.name)).toEqual(['a.txt', 'dir/b.txt'])
      expect(readZipEntry(file, entries[0]!).toString()).toBe('hello hello hello')
      expect(readZipEntry(file, entries[1]!).toString()).toBe('b')
    }
  })

  it('refuses what isn\'t a ZIP, and entries that don\'t match their checksum', () => {
    expect(() => zipEntries(write(new TextEncoder().encode('<html>not a zip</html>')))).toThrow(ZipError)

    const file = write(makeZip({ 'a.txt': 'hello' }, true))
    const [entry] = zipEntries(file)
    expect(() => readZipEntry(file, { ...entry!, crc: entry!.crc ^ 1 })).toThrow(/checksum/)
  })
})
