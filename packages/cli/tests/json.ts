import type { MavonEngineConfig } from '@mavonengine/core/Plugins/ProjectConfig'
import type { PackageJson } from '@mavonengine/core/Utils/json'
import { readFileSync } from 'node:fs'

/** A project file as the tests read it: package.json and mavonengine.json fields typed, the rest unknown */
export type ProjectJson = PackageJson & Partial<MavonEngineConfig> & {
  mavonengine?: { target?: string, engine?: string, server?: string }
  workspaces?: unknown
  mcpServers?: Record<string, { args?: string[], command?: string }>
}

/** A JSON file as `T`, by default a project file */
export function readJson<T = ProjectJson>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}
