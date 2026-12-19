import type { ServerChannel } from '@geckos.io/server'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import winston from 'winston'
import Transport from 'winston-transport'
import Player from '../../src/Networking/Entities/Player'
import Server from '../../src/Networking/Server/Server'

vi.mock('@geckos.io/server', () => ({
  default: vi.fn(() => ({
    onConnection: vi.fn(),
    connectionsManager: {
      connections: new Map(),
    },
    emit: vi.fn(),
    listen: vi.fn(),
  })),
}))

class TestClient extends Player {
  health = 100
  maxHealth = 100
  takeDamage(_amount: number): void { }
  heal(_amount: number): void { }
  override update(_delta: number): void { }
  override updateFromNetwork(_data: object): void { }
}

class TestServer extends Server<TestClient> {
  getStateSyncDistance(): number {
    return 0
  }

  protected onCommand(_command: unknown, _delta: number): void { }

  protected onConnection(channel: ServerChannel): TestClient {
    return new TestClient(channel.id)
  }
}

class Capture extends Transport {
  lines: { level: string, message: string }[] = []

  override log(info: { level: string, message: string }, next: () => void) {
    this.lines.push({ level: info.level, message: info.message })
    next()
  }
}

type Listener = (err: unknown) => void

describe('server uncaught errors', () => {
  let logger: winston.Logger
  let capture: Capture
  let exit: ReturnType<typeof vi.spyOn>
  let before: { exception: Listener[], rejection: Listener[] }

  const added = () => ({
    exception: (process.listeners('uncaughtException') as Listener[]).filter(l => !before.exception.includes(l)),
    rejection: (process.listeners('unhandledRejection') as Listener[]).filter(l => !before.rejection.includes(l)),
  })

  const errors = () => capture.lines.filter(line => line.level === 'error').map(line => line.message)

  function server(options: ConstructorParameters<typeof TestServer>[2] = {}) {
    const made = new TestServer(logger, undefined, {
      plugins: [],
      stopOnSignals: false,
      metrics: { logBufferSize: 0 },
      ...options,
    })
    vi.spyOn(made.http, 'start').mockImplementation(() => {})
    return made
  }

  beforeEach(() => {
    capture = new Capture()
    logger = winston.createLogger({
      transports: [capture],
    })
    exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    before = {
      exception: process.listeners('uncaughtException') as Listener[],
      rejection: process.listeners('unhandledRejection') as Listener[],
    }
    ;(Server as unknown as { exiting: boolean }).exiting = false
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('listens from start() until stop(), once for every server', async () => {
    const first = server()
    const second = server()
    expect(added().exception).toHaveLength(0)

    await first.start()
    await second.start()
    expect(added().exception).toHaveLength(1)
    expect(added().rejection).toHaveLength(1)

    await first.stop()
    expect(added().exception).toHaveLength(1)
    await second.stop()
    expect(added().exception).toHaveLength(0)
    expect(added().rejection).toHaveLength(0)
  })

  it('does not listen with exitOnUncaughtErrors off', async () => {
    const quiet = server({ exitOnUncaughtErrors: false })
    await quiet.start()
    expect(added().exception).toHaveLength(0)
    expect(added().rejection).toHaveLength(0)
    await quiet.stop()
  })

  it('writes an uncaught exception to the logger with its stack, then exits with 1', async () => {
    const running = server()
    await running.start()

    added().exception[0](new Error('tick blew up'))

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1))
    expect(errors()).toHaveLength(1)
    expect(errors()[0]).toContain('Uncaught exception, the server exits: Error: tick blew up')
    expect(errors()[0]).toContain('ServerUncaught.test.ts')
    await running.stop()
  })

  it('writes an unhandled rejection that is no Error', async () => {
    const running = server()
    await running.start()

    added().rejection[0]('just a string')

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1))
    expect(errors()).toEqual([
      'Unhandled promise rejection, the server exits: just a string',
    ])
    await running.stop()
  })

  it('writes why start() failed, once, also when nothing catches the rejection', async () => {
    const failing = server()
    const cause = new Error('bad route')
    failing.onHttp(() => {
      throw cause
    })

    await expect(failing.start()).rejects.toBe(cause)
    expect(errors()).toHaveLength(1)
    expect(errors()[0]).toContain('The server could not start: Error: bad route')

    added().rejection[0](cause)

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1))
    expect(errors()).toHaveLength(1)
    await failing.stop()
  })
})
