import type { NodeDefinition, NodeRunContext } from '@mavonengine/core/Graph/NodeRegistry'
import type { GraphValue } from '@mavonengine/core/Graph/types'
import type { FriendsNodeSide } from '../src/nodes'
import type { FriendEntry } from '../src/protocol'
import { describe, expect, it, vi } from 'vitest'
import { friendsNodes } from '../src/nodes'

type Node = Omit<NodeDefinition, 'plugin'>

function entry(id: string, relation: FriendEntry['relation'], online = false): FriendEntry {
  return {
    id,
    name: id,
    relation,
    online,
    since: '2026-01-01T00:00:00.000Z',
  }
}

function setup(entries: FriendEntry[] = []) {
  const side = {
    act: vi.fn(),
    entry: vi.fn((_player: string, friend: string) => entries.find(e => e.id === friend)),
    entries: vi.fn(() => entries),
  } satisfies FriendsNodeSide
  const nodes = friendsNodes(side)
  const node = (type: string): Node => nodes.find(definition => definition.type === type)!
  const run = (type: string, inputs: Record<string, GraphValue>, event: Record<string, GraphValue> = {}) => {
    const log = vi.fn()
    return {
      result: node(type).run!(inputs, { event, log } as unknown as NodeRunContext),
      log,
    }
  }
  return { side, nodes, node, run }
}

describe('the friends graph nodes', () => {
  it('are logic nodes in one category, each type once', () => {
    const { nodes } = setup()
    expect(nodes).toHaveLength(14)
    expect(new Set(nodes.map(node => node.type)).size).toBe(nodes.length)
    expect(nodes.every(node => node.category === 'Friends' && node.kinds.join() === 'logic')).toBe(true)
  })

  it('have an event for everything that happens, with who it happened to and the friend', () => {
    const { node, run } = setup()
    for (const event of [
      'request',
      'added',
      'removed',
      'online',
      'offline',
    ])
      expect(node(`on.${event}`).trigger).toBe(`friends:${event}`)

    expect(run('on.added', {}, { player: 'ada', friend: 'bob', name: 'Bob' }).result).toEqual({
      outputs: { player: 'ada', friend: 'bob', name: 'Bob' },
    })
  })

  it('act on a friend by id, or by name where a player is only known by name', () => {
    const { side, node, run } = setup()
    run('request', { player: 'ada', friend: '', name: ' Bob ' })
    expect(side.act).toHaveBeenLastCalledWith('ada', 'request', { name: 'Bob' })
    run('request', { player: '', friend: 'bob', name: 'ignored' })
    expect(side.act).toHaveBeenLastCalledWith('', 'request', { id: 'bob' })

    for (const action of [
      'accept',
      'decline',
      'cancel',
      'remove',
      'block',
      'unblock',
    ]) {
      run(action, { player: 'ada', friend: 'bob' })
      expect(side.act).toHaveBeenLastCalledWith('ada', action, { id: 'bob' })
    }
    expect(Object.keys(node('block').inputs)).toContain('name')
    expect(Object.keys(node('remove').inputs)).not.toContain('name')
  })

  it('log rather than act without a friend', () => {
    const { side, run } = setup()
    expect(run('remove', { player: 'ada', friend: ' ' }).log).toHaveBeenCalledWith('Remove Friend: no friend given')
    expect(side.act).not.toHaveBeenCalled()
  })

  it('say whether a player is a friend, here, or blocked', () => {
    const { node } = setup([
      entry('bob', 'friend', true),
      entry('cy', 'friend'),
      entry('dee', 'blocked'),
      entry('eve', 'incoming'),
    ])
    const is = (friend: string) => node('is').eval!({ player: '', friend }, {} as never)
    expect(is('bob')).toEqual({ friends: true, online: true, blocked: false })
    expect(is('cy')).toEqual({ friends: true, online: false, blocked: false })
    expect(is('dee')).toEqual({ friends: false, online: false, blocked: true })
    expect(is('nobody')).toEqual({ friends: false, online: false, blocked: false })
    expect(node('count').eval!({ player: '' }, {} as never)).toEqual({ friends: 2, online: 1, requests: 1 })
  })
})
