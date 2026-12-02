import type { VegetationGroup } from './vegetationGroupData.js'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseVegetationGroup, VEGETATION_DIR, VEGETATION_FILE_SUFFIX, VEGETATION_NAME_RE } from './vegetationGroupData.js'

/**
 * Node only. Reading and writing the project's vegetation groups, `<root>/vegetation/<name>.vegetation.json`, for the
 * dev server.
 */

export function vegetationFilePath(root: string, name: string): string {
  if (!VEGETATION_NAME_RE.test(name))
    throw new Error(`Invalid vegetation group name "${name}", use letters, digits, - and _`)
  return join(root, VEGETATION_DIR, `${name}${VEGETATION_FILE_SUFFIX}`)
}

/** Every vegetation group in the project, by file name. Broken files are passed to `onError` and left out */
export function readVegetationGroups(root: string, onError?: (file: string, err: Error) => void): VegetationGroup[] {
  const dir = join(root, VEGETATION_DIR)
  if (!existsSync(dir))
    return []
  return readdirSync(dir)
    .filter(file => file.endsWith(VEGETATION_FILE_SUFFIX) && VEGETATION_NAME_RE.test(file.slice(0, -VEGETATION_FILE_SUFFIX.length)))
    .sort()
    .flatMap((file) => {
      const name = file.slice(0, -VEGETATION_FILE_SUFFIX.length)
      try {
        return [
          {
            ...parseVegetationGroup(JSON.parse(readFileSync(join(dir, file), 'utf8')), name),
            name,
          },
        ]
      }
      catch (err) {
        onError?.(file, err as Error)
        return []
      }
    })
}

/** Write a vegetation group, named after the file. Written to a temporary file first and renamed */
export function writeVegetationFile(root: string, name: string, data: unknown): VegetationGroup {
  const file = vegetationFilePath(root, name)
  const group = {
    ...parseVegetationGroup(data, name),
    name,
  }
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(group, null, 2)}\n`)
  renameSync(tmp, file)
  return group
}

export function deleteVegetationFile(root: string, name: string): void {
  rmSync(vegetationFilePath(root, name), { force: true })
}
