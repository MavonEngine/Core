import { beforeEach, describe, expect, it, vi } from 'vitest'
import BaseGame from '../../src/BaseGame'
import NetworkManager from '../../src/Networking/Client/NetworkManager'
import { ClientCommand } from '../../src/Networking/Server/Commands'

const socket = vi.hoisted(() => ({
  connect: undefined as ((error?: unknown) => void) | undefined,
  disconnect: undefined as (() => void) | undefined,
  emit: undefined as unknown as ReturnType<typeof import('vitest')['vi']['fn']>,
}))

vi.mock('@geckos.io/client', () => ({
  geckos: vi.fn(() => {
    socket.emit = vi.fn()
    return {
      userData: {},
      on: vi.fn(),
      emit: socket.emit,
      close: vi.fn(),
      onConnect: (callback: (error?: unknown) => void) => void (socket.connect = callback),
      onDisconnect: (callback: () => void) => void (socket.disconnect = callback),
    }
  }),
}))

vi.mock('@dimforge/rapier3d-compat', () => ({
  version: vi.fn().mockReturnValue('0.0.0'),
}))

function sentLocales() {
  return socket.emit.mock.calls.filter(call => call[0] === ClientCommand.CL_LOCALE).map(call => (call[1] as { locale: string }).locale)
}

describe('network manager locale', () => {
  let game: BaseGame & { locale?: string }

  beforeEach(() => {
    game = new BaseGame(null)
  })

  it('tells the server the game\'s language once connected, and again when it changes', () => {
    game.locale = 'de'
    const network = new NetworkManager({})
    expect(sentLocales()).toEqual([])

    socket.connect!()
    expect(sentLocales()).toEqual(['de'])
    expect(socket.emit).toHaveBeenCalledWith(ClientCommand.CL_LOCALE, { locale: 'de' }, { reliable: true })

    // The initial `localeChanged`, once the messages loaded: nothing new to say
    game.trigger('localeChanged', 'de')
    expect(sentLocales()).toEqual(['de'])

    game.locale = 'fr'
    game.trigger('localeChanged', 'fr')
    expect(sentLocales()).toEqual(['de', 'fr'])
    network.destroy()
  })

  it('says it again after a reconnect, and nothing for a game without a locale', () => {
    game.locale = 'de'
    const network = new NetworkManager({})
    socket.connect!()
    socket.disconnect!()
    game.trigger('localeChanged', 'de')
    expect(sentLocales()).toEqual(['de'])

    socket.connect!()
    expect(sentLocales()).toEqual(['de', 'de'])
    network.destroy()

    game.locale = undefined
    const plain = new NetworkManager({})
    socket.connect!()
    expect(sentLocales()).toEqual([])
    plain.destroy()
  })
})
