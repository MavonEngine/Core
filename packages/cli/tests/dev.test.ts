import type { DashboardOptions } from '../src/commands/dashboard'
import type { DevOptions } from '../src/commands/dev'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkDevScript, descendants, detectPackageManager, devScriptOf, findProjectRoot, parseDevArgs, runDevCommand, startDev, startDevSession, startDevWithInstaller } from '../src/commands/dev'

let dir: string

function writePackage(path: string, pkg: object) {
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'package.json'), JSON.stringify(pkg))
}

const project = {
  dependencies: { '@mavonengine/core': '0.0.20' },
  scripts: { dev: 'concurrently ...' },
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mavonengine-dev-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('findProjectRoot', () => {
  it('finds the project in the start directory', () => {
    writePackage(dir, project)

    expect(findProjectRoot(dir)).toBe(dir)
  })

  it('walks up from a workspace to the project root', () => {
    writePackage(dir, project)
    writePackage(join(dir, 'client'), {
      scripts: { dev: 'vite' },
    })
    mkdirSync(join(dir, 'client', 'src'))

    expect(findProjectRoot(join(dir, 'client', 'src'))).toBe(dir)
  })

  it('accepts @mavonengine/core as a dev dependency', () => {
    writePackage(dir, {
      devDependencies: { '@mavonengine/core': '*' },
      scripts: { dev: 'x' },
    })

    expect(findProjectRoot(dir)).toBe(dir)
  })

  it('skips packages without a dev script', () => {
    writePackage(dir, project)
    writePackage(join(dir, 'lib'), {
      dependencies: { '@mavonengine/core': '*' },
    })

    expect(findProjectRoot(join(dir, 'lib'))).toBe(dir)
  })

  it('ignores unreadable package.json files', () => {
    writePackage(dir, project)
    mkdirSync(join(dir, 'broken'))
    writeFileSync(join(dir, 'broken', 'package.json'), '{ nope')

    expect(findProjectRoot(join(dir, 'broken'))).toBe(dir)
  })

  it('returns undefined outside a project', () => {
    writePackage(dir, {
      scripts: { dev: 'vite' },
    })

    expect(findProjectRoot(dir)).toBeUndefined()
  })
})

describe('devScriptOf', () => {
  it('prefers dev:server over dev', () => {
    expect(devScriptOf({
      scripts: { 'dev': 'mavonengine dev', 'dev:server': 'npm run dev --prefix server' },
    })).toBe('dev:server')
    expect(devScriptOf({
      scripts: { dev: 'vite' },
    })).toBe('dev')
    expect(devScriptOf({ scripts: {} })).toBeUndefined()
    expect(devScriptOf(undefined)).toBeUndefined()
  })

  it('lets findProjectRoot accept a project with only dev:server', () => {
    writePackage(dir, {
      ...project,
      scripts: { 'dev:server': 'node server.js' },
    })

    expect(findProjectRoot(dir)).toBe(dir)
  })
})

describe('checkDevScript', () => {
  it('returns the script to run', () => {
    writePackage(dir, {
      ...project,
      scripts: { 'dev': 'mavonengine dev', 'dev:server': 'node server.js' },
    })

    expect(checkDevScript(dir, {})).toBe('dev:server')
  })

  it('refuses a dev script that starts mavonengine dev again', () => {
    writePackage(dir, {
      ...project,
      scripts: { dev: 'mavonengine dev --no-open' },
    })

    expect(() => checkDevScript(dir, {})).toThrow('the \'dev\' script starts \'mavonengine dev\' again')
  })

  it('refuses to run inside the dev script it started, whatever the script says', () => {
    writePackage(dir, {
      ...project,
      scripts: { 'dev:server': 'npx some-wrapper' },
    })

    expect(() => checkDevScript(dir, { MAVONENGINE_DEV_SCRIPT: '1' })).toThrow('starts \'mavonengine dev\' again')
  })
})

describe('detectPackageManager', () => {
  it('defaults to npm', () => {
    expect(detectPackageManager(dir)).toBe('npm')
  })

  it.each([
    ['package-lock.json', 'npm'],
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lock', 'bun'],
    ['bun.lockb', 'bun'],
  ])('picks the manager from %s', (lockfile, expected) => {
    writeFileSync(join(dir, lockfile), '')

    expect(detectPackageManager(dir)).toBe(expected)
  })
})

describe('descendants', () => {
  it('collects the whole tree below a process', () => {
    const ps = `
      1     0
     10     1
     11    10
     12    10
     13    11
     20     1
    `

    expect(descendants(10, ps).sort()).toEqual([11, 12, 13])
    expect(descendants(13, ps)).toEqual([])
  })
})

describe('parseDevArgs', () => {
  it('defaults to the current directory', () => {
    expect(parseDevArgs([], '/work')).toMatchObject({
      cwd: resolve('/work'),
    })
  })

  it('resolves --cwd against the current directory', () => {
    expect(parseDevArgs(['--cwd', 'game'], '/work')).toMatchObject({
      cwd: resolve('/work/game'),
    })
  })

  it('opens the browser unless --no-open is passed or the terminal is an SSH session', () => {
    expect(parseDevArgs([], '/work', {})).toMatchObject({
      dashboard: { openBrowser: true, clientUrl: 'http://localhost:8050/' },
    })
    expect(parseDevArgs(['--no-open'], '/work', {})).toMatchObject({
      dashboard: { openBrowser: false },
    })
    expect(parseDevArgs([], '/work', { SSH_TTY: '/dev/ttys001' })).toMatchObject({
      dashboard: { openBrowser: false },
    })
  })

  it('shows the dashboard for the local server by default', () => {
    const options = parseDevArgs([], '/work', {})

    expect(options).toMatchObject({
      dashboard: { intervalMs: 1000, transparent: false },
    })
    expect(((options as DevOptions).dashboard as DashboardOptions).source.label).toBe('http://localhost:8050/api/game/metrics')
  })

  it('passes dashboard options on', () => {
    const options = parseDevArgs([
      '--port',
      '9000',
      '--theme',
      'nord',
      '--transparent',
    ], '/work', {})

    expect(options).toMatchObject({
      dashboard: { theme: 'nord', transparent: true },
    })
    expect(((options as DevOptions).dashboard as DashboardOptions).source.label).toBe('http://localhost:9000/api/game/metrics')
  })

  it('turns the dashboard off with --no-dashboard', () => {
    expect(parseDevArgs(['--no-dashboard'], '/work')).toEqual({
      cwd: resolve('/work'),
      dashboard: false,
    })
  })

  it('rejects a bad dashboard port', () => {
    expect(() => parseDevArgs(['--port', 'x'])).toThrow(/--port/)
  })

  it('returns help', () => {
    expect(parseDevArgs(['-h'])).toBe('help')
  })

  it('rejects unknown flags', () => {
    expect(() => parseDevArgs(['--nope'])).toThrow()
  })
})

describe('runDevCommand', () => {
  it('fails with a usage error outside a project', async () => {
    await expect(runDevCommand({ cwd: dir, dashboard: false })).rejects.toThrow(/no MavonEngine project found/)
  })

  it('runs the dev script and returns its exit code', async () => {
    writePackage(dir, {
      ...project,
      scripts: { dev: 'node -e "process.exit(3)"' },
    })

    expect(await runDevCommand({ cwd: dir, dashboard: false })).toBe(3)
  })

  it('runs dev:server when the project has one', async () => {
    writePackage(dir, {
      ...project,
      scripts: { 'dev': 'mavonengine dev', 'dev:server': 'node -e "process.exit(4)"' },
    })

    expect(await runDevCommand({ cwd: dir, dashboard: false })).toBe(4)
  })

  it('fails before starting anything when dev would start itself', async () => {
    writePackage(dir, {
      ...project,
      scripts: { dev: 'mavonengine dev' },
    })

    await expect(runDevCommand({ cwd: dir, dashboard: false })).rejects.toThrow('dev:server')
  })
})

describe.skipIf(process.platform === 'win32')('startDev', () => {
  it('captures the output of the dev script', async () => {
    writePackage(dir, {
      ...project,
      scripts: { dev: 'node -e "console.log(\'hello from dev\')"' },
    })

    const dev = startDev(dir, { capture: true })

    expect(await dev.exited).toBe(0)
    expect(dev.output()).toContain('hello from dev')
  })

  it('marks the environment of the dev script', async () => {
    writePackage(dir, {
      ...project,
      scripts: { 'dev:server': 'node -e "console.log(\'flag=\' + process.env.MAVONENGINE_DEV_SCRIPT)"' },
    })

    const dev = startDev(dir, { capture: true })

    expect(await dev.exited).toBe(0)
    expect(dev.output()).toContain('running \'npm run dev:server\'')
    expect(dev.output()).toContain('flag=1')
  })

  it('stops the dev script and everything it started', async () => {
    // A grandchild that ignores SIGTERM, like a server that hangs on shutdown
    writeFileSync(join(dir, 'server.cjs'), `
      process.on('SIGTERM', () => {})
      require('node:fs').writeFileSync('server.pid', String(process.pid))
      setInterval(() => {}, 1000)
    `)
    writePackage(dir, {
      ...project,
      scripts: { dev: 'node server.cjs' },
    })

    const dev = startDev(dir, { capture: true })
    const pidFile = join(dir, 'server.pid')
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5000 })
    const serverPid = Number(readFileSync(pidFile, 'utf8'))

    await dev.stop()

    expect(() => process.kill(serverPid, 0)).toThrow()
  }, 15000)
})

describe.skipIf(process.platform === 'win32')('startDevSession', () => {
  /** A dev script that counts how often it was started and then keeps running */
  function countingProject() {
    writeFileSync(join(dir, 'server.cjs'), `
      const fs = require('node:fs')
      const runs = fs.existsSync('runs') ? Number(fs.readFileSync('runs', 'utf8')) : 0
      fs.writeFileSync('runs', String(runs + 1))
      fs.writeFileSync('control', process.env.MAVONENGINE_DEV_CONTROL_URL + ' ' + process.env.MAVONENGINE_DEV_CONTROL_TOKEN)
      console.log('run ' + (runs + 1))
      setInterval(() => {}, 1000)
    `)
    writePackage(dir, {
      ...project,
      scripts: { dev: 'node server.cjs' },
    })
  }
  const runs = () => existsSync(join(dir, 'runs'))
    ? Number(readFileSync(join(dir, 'runs'), 'utf8'))
    : 0

  it('restarts the dev script without counting that as its exit', async () => {
    countingProject()
    const session = startDevSession(dir, { capture: true })
    let exited = false
    void session.exited.then(() => exited = true)
    await vi.waitFor(() => expect(runs()).toBe(1), { timeout: 5000 })

    await session.restart()
    await vi.waitFor(() => expect(runs()).toBe(2), { timeout: 5000 })

    expect(exited).toBe(false)
    // Written after the file the wait above looks at, and it arrives through a pipe
    await vi.waitFor(() => expect(session.output()).toContain('run 2'), { timeout: 5000 })

    await session.stop()
    await session.exited
    expect(exited).toBe(true)
  }, 20000)

  it('lets the dev script reach the installer, which restarts it after an install', async () => {
    countingProject()
    const output: string[] = []
    const { session, installer, close } = await startDevWithInstaller(dir, {
      capture: true,
      onOutput: text => output.push(text),
    })
    // No package manager here: the install itself is covered by the install command's tests
    installer['options'].install = async (_root: string, packages: string[], write: (text: string) => void) => {
      write(`installed ${packages.join(' ')}\n`)
      return 0
    }
    await vi.waitFor(() => expect(runs()).toBe(1), { timeout: 5000 })

    const [url, token] = readFileSync(join(dir, 'control'), 'utf8').split(' ')
    const started = await fetch(`${url}/install`, {
      method: 'POST',
      headers: { 'x-mavonengine-dev-token': token },
      body: JSON.stringify({
        packages: ['forest'],
      }),
    })
    expect(started.status).toBe(202)
    await installer.finished

    expect(installer.job).toMatchObject({
      status: 'done',
      packages: ['forest'],
    })
    await vi.waitFor(() => expect(runs()).toBe(2), { timeout: 5000 })
    expect(output.join('')).toContain('installed forest')
    expect(output.join('')).toContain('restarting the dev script')

    await session.stop()
    await close()
  }, 20000)
})
