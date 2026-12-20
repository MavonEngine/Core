import type { EditorPluginContext } from '@mavonengine/core/Plugins/types'
import type { Mock } from 'vitest'
// @vitest-environment jsdom

import type { ChatMessage } from '../src/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ChatBox, { nameColor } from '../src/ChatBox'
import plugin, { chat, CHAT_EVENT, sendChat } from '../src/client'

const said = (text: string, id = 1, from: ChatMessage['from'] = { id: 'a1', name: 'Ada' }): ChatMessage => ({ id, from, text, at: 0 })

function key(target: EventTarget, name: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', {
    key: name,
    bubbles: true,
    cancelable: true,
    ...init,
  })
  target.dispatchEvent(event)
  return event
}

afterEach(() => {
  document.body.replaceChildren()
  document.head.replaceChildren()
})

describe('chatBox', () => {
  it('shows who said what, as text', () => {
    const box = new ChatBox({
      send: () => {},
    })

    box.add(said('hello <b>there</b>'))
    box.add(said('<img src=x onerror=alert(1)>', 2, { id: 'b2', name: '<script>Bob</script>' }))

    const lines = [...box.log.children]
    expect(lines.map(line => line.textContent)).toEqual(['Adahello <b>there</b>', '<script>Bob</script><img src=x onerror=alert(1)>'])
    // Nothing a player sends becomes an element
    expect(box.log.querySelector('b, img, script')).toBeNull()
    expect(lines[0].querySelector('.mavonengine-chat-name')!.textContent).toBe('Ada')
  })

  it('tells players apart by colour, the same one every time', () => {
    const box = new ChatBox({
      send: () => {},
    })
    box.add(said('one'))
    box.add(said('two', 2, { id: 'b2', name: 'Bob' }))
    box.add(said('three', 3))

    const colors = Array.from(box.log.querySelectorAll<HTMLElement>('.mavonengine-chat-name'), name => name.style.color)
    expect(colors[0]).toBe(colors[2])
    expect(colors[0]).not.toBe(colors[1])
    expect(nameColor('a1')).toBe(nameColor('a1'))
  })

  it('shows what the server says and notices apart from what players say', () => {
    const box = new ChatBox({
      send: () => {},
    })

    box.add(said('Ada joined', 1, null))
    box.notice('You are sending messages too fast, wait 3 s')

    expect(Array.from(box.log.children, line => [line.className, line.textContent])).toEqual([
      ['mavonengine-chat-system', 'Ada joined'],
      ['mavonengine-chat-notice', 'You are sending messages too fast, wait 3 s'],
    ])
  })

  it('keeps only the newest lines', () => {
    const box = new ChatBox({
      send: () => {},
      maxMessages: 3,
    })

    for (let i = 1; i <= 5; i++)
      box.add(said(`message ${i}`, i))

    expect(Array.from(box.log.children, line => line.textContent)).toEqual(['Adamessage 3', 'Adamessage 4', 'Adamessage 5'])
  })

  it('sends what is typed on Enter and gives the keyboard back to the game', () => {
    const send = vi.fn()
    const box = new ChatBox({ send })
    box.input.focus()
    box.input.value = '  hello  '

    key(box.input, 'Enter')

    expect(send).toHaveBeenCalledWith('hello')
    expect(box.input.value).toBe('')
    expect(document.activeElement).not.toBe(box.input)
  })

  it('sends nothing for an empty line, or while an input method is composing', () => {
    const send = vi.fn()
    const box = new ChatBox({ send })
    box.input.focus()

    box.input.value = '   '
    key(box.input, 'Enter')
    expect(send).not.toHaveBeenCalled()

    box.input.focus()
    box.input.value = 'にほ'
    key(box.input, 'Enter', { isComposing: true })
    expect(send).not.toHaveBeenCalled()
    expect(box.input.value).toBe('にほ')
  })

  it('starts typing on the open key, and leaves on Escape', () => {
    const box = new ChatBox({
      send: () => {},
    })

    const opened = key(document.body, 'Enter')
    expect(document.activeElement).toBe(box.input)
    expect(opened.defaultPrevented).toBe(true)
    expect(box.element.classList.contains('open')).toBe(true)

    key(box.input, 'Escape')
    expect(document.activeElement).not.toBe(box.input)
    expect(box.element.classList.contains('open')).toBe(false)
  })

  it('doesn\'t take the keyboard from something else that is being typed in', () => {
    const box = new ChatBox({
      send: () => {},
    })
    const other = document.createElement('input')
    document.body.appendChild(other)
    other.focus()

    key(other, 'Enter')

    expect(document.activeElement).toBe(other)
    expect(box.element.classList.contains('open')).toBe(false)
  })

  it('keeps what is typed in the chat away from the game\'s key handlers', () => {
    const box = new ChatBox({
      send: () => {},
    })
    const game = vi.fn()
    window.addEventListener('keydown', game)
    window.addEventListener('keyup', game)
    box.input.focus()

    key(box.input, 'w')
    box.input.dispatchEvent(new KeyboardEvent('keyup', { key: 'w', bubbles: true }))
    expect(game).not.toHaveBeenCalled()

    // The game still gets its keys otherwise
    key(document.body, 'w')
    expect(game).toHaveBeenCalledTimes(1)
    window.removeEventListener('keydown', game)
    window.removeEventListener('keyup', game)
  })

  it('takes a different open key, placeholder and length', () => {
    const box = new ChatBox({
      send: () => {},
      openKey: 't',
      placeholder: 'Say something',
      maxLength: 80,
    })

    expect(box.input.placeholder).toBe('Say something')
    expect(box.input.maxLength).toBe(80)
    key(document.body, 'Enter')
    expect(document.activeElement).not.toBe(box.input)
    key(document.body, 't')
    expect(document.activeElement).toBe(box.input)
    expect(new ChatBox({
      send: () => {},
    }).input.placeholder).toBe('Press Enter to chat')
  })

  it('can be hidden, and doesn\'t open while it is', () => {
    const box = new ChatBox({
      send: () => {},
    })
    box.input.focus()

    box.hide()
    expect(box.element.hidden).toBe(true)
    key(document.body, 'Enter')
    expect(document.activeElement).not.toBe(box.input)

    box.show()
    key(document.body, 'Enter')
    expect(document.activeElement).toBe(box.input)
  })

  it('adds its style once, and cleans up after itself', () => {
    const first = new ChatBox({
      send: () => {},
    })
    const second = new ChatBox({
      send: () => {},
    })
    expect(document.querySelectorAll('#mavonengine-chat-style')).toHaveLength(1)
    expect(first.log.getAttribute('role')).toBe('log')

    first.destroy()
    second.destroy()
    expect(document.querySelector('.mavonengine-chat')).toBeNull()
    key(document.body, 'Enter')
    expect(document.activeElement).toBe(document.body)
  })
})

describe('chat client plugin', () => {
  /** A game as far as the chat sees it: events, and a connection that shows up later */
  function game(options: object = {}) {
    const handlers = new Map<string, (data: unknown) => void>()
    const socket = {
      on: vi.fn((event: string, callback: (data: unknown) => void) => void handlers.set(event, callback)),
      emit: vi.fn(),
    }
    const instance: { trigger: Mock, network?: { socket: unknown } } = {
      trigger: vi.fn(),
    }
    const ctx = {
      game: instance,
      options,
      package: '@mavonengine/chat',
      logger: null,
    } as unknown as Omit<EditorPluginContext, 'logger'> & { logger: { error: Mock } | null }

    plugin.setup!(ctx as never)

    return {
      ctx,
      socket,
      instance,
      connect: () => {
        instance.network = { socket }
        plugin.update!(0.016, ctx as never)
      },
      receive: (event: string, data: unknown) => handlers.get(event)?.(data),
      log: () => Array.from(document.querySelectorAll('.mavonengine-chat-log li'), line => line.textContent),
      input: () => document.querySelector<HTMLInputElement>('.mavonengine-chat-input')!,
    }
  }

  it('puts the chat on screen and waits for the game to connect', () => {
    const { ctx, socket, connect } = game()

    expect(document.querySelector('.mavonengine-chat')).not.toBeNull()
    plugin.update!(0.016, ctx as never)
    expect(socket.on).not.toHaveBeenCalled()
    expect(sendChat(ctx, 'too early')).toBe(false)

    connect()
    connect()

    // Listens once, however often it is updated
    expect(socket.on.mock.calls.map(call => call[0])).toEqual(['chat:message', 'chat:history', 'chat:notice'])
  })

  it('sends what is typed to the server, reliably', () => {
    const { socket, connect, input } = game()
    connect()

    input().focus()
    input().value = 'hello'
    key(input(), 'Enter')

    expect(socket.emit).toHaveBeenCalledWith('chat:send', { text: 'hello' }, { reliable: true })
  })

  it('shows what is said and tells the game', () => {
    const { connect, receive, instance, log } = game()
    connect()

    receive('chat:history', {
      messages: [
        said('earlier', 1),
      ],
    })
    receive('chat:message', said('now', 2))
    receive('chat:notice', { text: 'You are muted' })

    expect(log()).toEqual(['Adaearlier', 'Adanow', 'You are muted'])
    // What is said right now is a message, e.g. for a bubble over the player. The rest has events of its own
    expect(instance.trigger.mock.calls).toEqual([
      [
        'chat:history',
        [
          said('earlier', 1),
        ],
      ],
      [
        CHAT_EVENT,
        said('now', 2),
      ],
      ['chat:notice', 'You are muted'],
    ])
    expect(CHAT_EVENT).toBe('chat:message')
  })

  describe('chat(game)', () => {
    it('tells the game\'s own listeners messages, notices and the history', () => {
      const { connect, receive, instance } = game({ ui: false })
      const heard: unknown[] = []
      // Registered before the game connected
      chat(instance as never).onMessage(message => heard.push(['message', message.text]))
      chat(instance as never).onNotice(text => heard.push(['notice', text]))
      const offHistory = chat(instance as never).onHistory(messages => heard.push([
        'history',
        messages.map(message => message.text),
      ]))
      connect()

      receive('chat:history', {
        messages: [
          said('earlier', 1),
          said('before that', 2),
        ],
      })
      receive('chat:message', said('now', 3))
      receive('chat:notice', { text: 'You are muted' })

      expect(heard).toEqual([
        [
          'history',
          ['earlier', 'before that'],
        ],
        ['message', 'now'],
        ['notice', 'You are muted'],
      ])

      // What a listener registered returns stops it
      offHistory()
      receive('chat:history', { messages: [] })
      expect(heard).toHaveLength(3)
    })

    it('sends for the game, once it is connected', () => {
      const { connect, socket, instance } = game({ ui: false })

      expect(chat(instance as never).send('too early')).toBe(false)
      connect()

      expect(chat(instance as never).send('hello')).toBe(true)
      expect(socket.emit).toHaveBeenCalledWith('chat:send', { text: 'hello' }, { reliable: true })
    })

    it('hands out the chat box, to add lines to or hide', () => {
      const withBox = game()
      const box = chat(withBox.instance as never).box!

      box.notice('Welcome to the server')
      expect(withBox.log()).toEqual(['Welcome to the server'])
      box.hide()
      expect(document.querySelector<HTMLElement>('.mavonengine-chat')!.hidden).toBe(true)

      document.body.replaceChildren()
      expect(chat(game({ ui: false }).instance).box).toBeUndefined()
    })

    it('is the same for the game and the plugin, and one per game', () => {
      const first = game({ ui: false })
      const second = game({ ui: false })

      expect(chat(first.instance as never)).toBe(chat(first.instance as never))
      expect(chat(first.instance as never)).not.toBe(chat(second.instance as never))
    })

    it('keeps going when a listener throws', () => {
      const { connect, receive, instance, ctx } = game({ ui: false })
      ctx.logger = {
        error: vi.fn(),
      }
      const heard: string[] = []
      chat(instance as never).onMessage(() => {
        throw new Error('boom')
      })
      chat(instance as never).onMessage(message => heard.push(message.text))
      connect()

      receive('chat:message', said('still heard'))

      expect(heard).toEqual(['still heard'])
      expect(ctx.logger!.error).toHaveBeenCalledWith(expect.stringContaining('a listener threw'))
    })
  })

  it('sits in the corner it is told to', () => {
    game({ position: 'top-right' })
    expect(document.querySelector('.mavonengine-chat')!.classList.contains('top-right')).toBe(true)

    document.body.replaceChildren()
    game({ position: 'somewhere' })
    expect(document.querySelector('.mavonengine-chat')!.classList.contains('bottom-left')).toBe(true)
  })

  it('lets the game talk and listen without the chat box', () => {
    const { ctx, socket, connect, receive, instance } = game({ ui: false })
    connect()

    expect(document.querySelector('.mavonengine-chat')).toBeNull()
    expect(sendChat(ctx, 'from the game\'s own UI')).toBe(true)
    expect(socket.emit).toHaveBeenCalledWith('chat:send', { text: 'from the game\'s own UI' }, { reliable: true })

    receive('chat:message', said('hi'))
    expect(instance.trigger).toHaveBeenCalledWith('chat:message', said('hi'))
  })

  it('takes its options from mavonengine.json', () => {
    const { input } = game({
      openKey: 't',
      placeholder: 'Talk',
      maxLength: 50,
      maxMessages: 'lots',
    })

    expect(input().placeholder).toBe('Talk')
    expect(input().maxLength).toBe(50)
    key(document.body, 't')
    expect(document.activeElement).toBe(input())
  })

  it('hides while the editor is open', () => {
    const { ctx } = game()

    plugin.editor!(ctx as never)

    expect(document.querySelector<HTMLElement>('.mavonengine-chat')!.hidden).toBe(true)
  })

  it('follows a new connection', () => {
    const { ctx, instance, connect } = game()
    connect()
    const reconnected = {
      on: vi.fn(),
      emit: vi.fn(),
    }
    instance.network = { socket: reconnected }

    plugin.update!(0.016, ctx as never)
    sendChat(ctx, 'still here')

    expect(reconnected.on).toHaveBeenCalledTimes(3)
    expect(reconnected.emit).toHaveBeenCalledWith('chat:send', { text: 'still here' }, { reliable: true })
  })
})
