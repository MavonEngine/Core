import { Buffer } from 'node:buffer'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { crc32, inflateRawSync } from 'node:zlib'

/*
 * Just enough of the ZIP format to take a few files out of an ambientCG download: the central directory, stored and
 * deflated entries, read from disk one entry at a time (an 8K download is hundreds of megabytes). No ZIP64, no
 * encryption: ambientCG's JPG downloads need neither.
 */

const EOCD = 0x06054B50
const CENTRAL = 0x02014B50
const LOCAL = 0x04034B50
/** The end record is 22 bytes, then a comment of up to 65535 */
const EOCD_SEARCH = 22 + 0xFFFF

export class ZipError extends Error {}

export interface ZipEntry {
  name: string
  method: number
  crc: number
  compressedSize: number
  size: number
  localOffset: number
}

function read(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length)
  const got = readSync(fd, buffer, 0, length, position)
  if (got !== length)
    throw new ZipError('The archive ends early')
  return buffer
}

/** The entries of the archive at `file`, from its central directory */
export function zipEntries(file: string): ZipEntry[] {
  const fd = openSync(file, 'r')
  try {
    return readEntries(fd)
  }
  finally {
    closeSync(fd)
  }
}

function readEntries(fd: number): ZipEntry[] {
  const size = fstatSync(fd).size
  const tailLength = Math.min(size, EOCD_SEARCH)
  const tail = read(fd, size - tailLength, tailLength)
  let end = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD) {
      end = i
      break
    }
  }
  if (end < 0)
    throw new ZipError('Not a ZIP archive')

  const count = tail.readUInt16LE(end + 10)
  const directorySize = tail.readUInt32LE(end + 12)
  const directoryOffset = tail.readUInt32LE(end + 16)
  if (count === 0xFFFF || directorySize === 0xFFFFFFFF || directoryOffset === 0xFFFFFFFF)
    throw new ZipError('ZIP64 archives aren\'t supported')
  if (directoryOffset + directorySize > size)
    throw new ZipError('The archive\'s directory is outside it')

  const directory = read(fd, directoryOffset, directorySize)
  const entries: ZipEntry[] = []
  let at = 0
  for (let i = 0; i < count; i++) {
    if (at + 46 > directory.length || directory.readUInt32LE(at) !== CENTRAL)
      throw new ZipError('The archive\'s directory is damaged')
    const nameLength = directory.readUInt16LE(at + 28)
    entries.push({
      method: directory.readUInt16LE(at + 10),
      crc: directory.readUInt32LE(at + 16),
      compressedSize: directory.readUInt32LE(at + 20),
      size: directory.readUInt32LE(at + 24),
      localOffset: directory.readUInt32LE(at + 42),
      name: directory.toString('utf8', at + 46, at + 46 + nameLength),
    })
    at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32)
  }
  return entries
}

/** The contents of `entry`, checked against its size and CRC */
export function readZipEntry(file: string, entry: ZipEntry): Buffer {
  const fd = openSync(file, 'r')
  try {
    const header = read(fd, entry.localOffset, 30)
    if (header.readUInt32LE(0) !== LOCAL)
      throw new ZipError(`${entry.name} is damaged`)
    if (header.readUInt16LE(6) & 1)
      throw new ZipError(`${entry.name} is encrypted`)
    const start = entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
    const raw = read(fd, start, entry.compressedSize)
    let data: Buffer
    if (entry.method === 0)
      data = raw
    else if (entry.method === 8)
      data = inflateRawSync(raw)
    else
      throw new ZipError(`${entry.name} uses compression method ${entry.method}, which isn't supported`)
    if (data.length !== entry.size || crc32(data) !== entry.crc)
      throw new ZipError(`${entry.name} doesn't match its checksum`)
    return data
  }
  finally {
    closeSync(fd)
  }
}
