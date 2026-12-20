import type { ServerChannel } from '@geckos.io/server'
import type { IncomingMessage } from 'node:http'
import type { Mock } from 'vitest'
import type { ServerPluginContext } from '../../src/Plugins/types'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import geckos from '@geckos.io/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import winston from 'winston'
import Player from '../../src/Networking/Entities/Player'
import { ClientCommand } from '../../src/Networking/Server/Commands'
import Server from '../../src/Networking/Server/Server'
import { tempProject, writeConfig, writeFile } from '../Plugins/fixtures'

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

type Authorize = (authorization: string | undefined, request: IncomingMessage) => Promise<unknown>

function accepting(languages?: string): IncomingMessage {
  return {
    headers: languages === undefined
      ? {}
      : { 'accept-language': languages },
  } as IncomingMessage
}

describe('server translations', () => {
  let logger: winston.Logger
  let root: string

  beforeEach(() => {
    logger = winston.createLogger({ transports: [], silent: true })
    vi.mocked(geckos).mockClear()
    root = tempProject()
    writeConfig(root, { plugins: {} })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  /** The server, started, with what it gave geckos and the context of its one plugin */
  async function started(options: ConstructorParameters<typeof TestServer>[2] = {}) {
    let ctx: ServerPluginContext | undefined
    const server = new TestServer(logger, undefined, {
      stopOnSignals: false,
      root,
      plugins: [
        {
          package: '@mavonengine/auth',
          options: {},
          plugin: {
            setup: (context) => {
              ctx = context
              context.translations({
                en: {
                  error: { taken: 'That username is taken' },
                  hello: 'Hello {name}',
                },
                de: { hello: 'Hallo {name}' },
              })
            },
          },
        },
      ],
      ...options,
    })
    vi.spyOn(server.http, 'start').mockImplementation(() => {})
    const socket = vi.mocked(geckos).mock.results.at(-1)!.value as { onConnection: Mock<(handler: (channel: unknown) => void) => void> }
    const authorize = vi.mocked(geckos).mock.calls.at(-1)![0]!.authorization as Authorize
    await server.start()

    /** A client connecting with the browser languages `languages` */
    const connect = async (id: string, languages?: string) => {
      const handlers: Record<string, (data?: unknown) => void> = {}
      let disconnect = () => {}
      const channel = {
        id,
        userData: await authorize(undefined, accepting(languages)),
        emit: vi.fn(),
        on: (event: string, handler: (data?: unknown) => void) => void (handlers[event] = handler),
        onDisconnect: (handler: () => void) => void (disconnect = handler),
      } as unknown as ServerChannel
      socket.onConnection.mock.calls[0][0](channel)
      return {
        channel,
        handlers,
        disconnect: () => disconnect(),
        player: server.game.world.entities.items.get(id) as TestClient,
      }
    }

    return { server, ctx: ctx!, connect }
  }

  it('reads the project\'s locale files, over the plugins\' own texts', async () => {
    writeFile(join(root, 'locales', 'en.json'), JSON.stringify({
      menu: { play: 'Play' },
    }))
    writeFile(join(root, 'locales', 'de.json'), JSON.stringify({
      'menu': { play: 'Spielen' },
      '@mavonengine/auth:error.taken': 'Der Name ist vergeben',
    }))
    const { server, ctx } = await started()

    expect(server.game.translations.t('menu.play', undefined, 'de')).toBe('Spielen')
    expect(ctx.t('error.taken')).toBe('That username is taken')
    expect(ctx.t('error.taken', undefined, 'de-AT')).toBe('Der Name ist vergeben')
    expect(ctx.t('hello', { name: 'Ada' }, 'de')).toBe('Hallo Ada')
    expect(ctx.t('hello', { name: 'Ada' }, 'fr')).toBe('Hello Ada')
    await server.stop()
  })

  it('takes the default locale from the options, else mavonengine.json', async () => {
    writeConfig(root, { plugins: {}, defaultLocale: 'de' })
    const configured = await started()
    expect(configured.server.game.translations.fallback).toBe('de')
    expect(configured.ctx.t('hello', { name: 'Ada' }, 'fr')).toBe('Hallo Ada')
    await configured.server.stop()

    const optioned = await started({ defaultLocale: 'pt_br' })
    expect(optioned.server.game.translations.fallback).toBe('pt-BR')
    await optioned.server.stop()
  })

  it('knows a connection\'s language from its browser, then from what its game says', async () => {
    const { server, ctx, connect } = await started()
    const changed = vi.fn()
    server.game.on('peerLocale', changed)

    const german = await connect('chan-de', 'fr, de-CH;q=0.9, en;q=0.8')
    const other = await connect('chan-ja', 'ja')
    const silent = await connect('chan-none')

    expect(ctx.localeOf(german.channel)).toBe('de')
    expect(german.player.locale).toBe('de')
    expect(ctx.localeOf(other.channel)).toBe('en')
    expect(silent.player.locale).toBe('en')

    other.handlers[ClientCommand.CL_LOCALE]({ locale: 'de_at' })
    expect(ctx.localeOf(other.channel)).toBe('de-AT')
    expect(other.player.locale).toBe('de-AT')
    expect(changed).toHaveBeenCalledWith({ channel: other.channel, locale: 'de-AT' })

    // What is no language tag changes nothing
    other.handlers[ClientCommand.CL_LOCALE]({ locale: '../../etc' })
    other.handlers[ClientCommand.CL_LOCALE]()
    expect(ctx.localeOf(other.channel)).toBe('de-AT')

    other.disconnect()
    expect(ctx.localeOf(other.channel)).toBe('en')
    await server.stop()
  })

  it('keeps the identity the auth plugin gave when it notes the language', async () => {
    const { server, ctx, connect } = await started({
      plugins: [
        {
          package: '@mavonengine/auth',
          options: {},
          plugin: {
            setup: context => context.translations({ en: {}, de: {} }),
            authorize: () => ({ id: 'acc-1', name: 'alice' }),
          },
        },
        {
          package: 'game',
          options: {},
          plugin: {},
        },
      ],
    })
    void ctx

    const { channel, player } = await connect('chan-1', 'de')

    expect(player.identity).toEqual({ id: 'acc-1', name: 'alice' })
    expect(server.localeOf(channel)).toBe('de')
    await server.stop()
  })

  it('answers an HTTP request in the best language the game has', async () => {
    const { server, ctx } = await started()

    expect(ctx.requestLocale(accepting('de-AT, en;q=0.5'))).toBe('de')
    expect(ctx.requestLocale(accepting('ja, *;q=0.1'))).toBe('en')
    expect(ctx.requestLocale(accepting())).toBe('en')
    await server.stop()
  })
})
