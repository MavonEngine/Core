import type { FriendAction, FriendEntry, FriendTarget, Relation } from './protocol'
import { MAX_NAME } from './protocol'

export type FriendsPosition = 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right'

export interface FriendsPanelOptions {
  /** Do what the player clicked. Rejects with the reason in words when it wasn't done */
  act(action: FriendAction, target: FriendTarget): Promise<unknown>
  /** Key that opens and closes the list while the game has the keyboard. Default `o` */
  toggleKey?: string
  /** Corner of the page it sits in. Default `top-right` */
  position?: FriendsPosition
  document?: Document
}

const POSITIONS: FriendsPosition[] = [
  'bottom-left',
  'bottom-right',
  'top-left',
  'top-right',
]

const STYLE_ID = 'mavonengine-friends-style'

/** Colours come from custom properties, so a game restyles it by setting them on `.mavonengine-friends` or a parent */
const STYLE = `
.mavonengine-friends {
  --friends-bg: rgb(12 14 18 / 82%);
  --friends-text: #f2f4f7;
  --friends-muted: #aab2bf;
  --friends-accent: #6cb6ff;
  --friends-online: #5fd38d;
  --friends-border: rgb(255 255 255 / 16%);
  position: fixed;
  top: 12px;
  right: 12px;
  z-index: 50;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  width: min(280px, calc(100vw - 24px));
  font: 13px/1.45 system-ui, -apple-system, 'Segoe UI', sans-serif;
  color: var(--friends-text);
  pointer-events: none;
}
.mavonengine-friends.top-left, .mavonengine-friends.bottom-left { right: auto; left: 12px; align-items: flex-start; }
.mavonengine-friends.bottom-left, .mavonengine-friends.bottom-right { top: auto; bottom: 12px; flex-direction: column-reverse; }
.mavonengine-friends[hidden], .mavonengine-friends [hidden] { display: none; }
.mavonengine-friends button, .mavonengine-friends input {
  border: 1px solid var(--friends-border);
  border-radius: 6px;
  background: var(--friends-bg);
  color: inherit;
  font: inherit;
  pointer-events: auto;
}
.mavonengine-friends button { padding: 4px 9px; cursor: pointer; }
.mavonengine-friends button:hover, .mavonengine-friends input:focus { outline: 1px solid var(--friends-accent); }
.mavonengine-friends-badge { margin-left: 6px; padding: 0 6px; border-radius: 9px; background: var(--friends-accent); color: #10141a; font-weight: 600; }
.mavonengine-friends-panel {
  box-sizing: border-box;
  width: 100%;
  max-height: min(420px, 70vh);
  padding: 10px;
  border: 1px solid var(--friends-border);
  border-radius: 6px;
  background: var(--friends-bg);
  overflow-y: auto;
  scrollbar-width: thin;
  pointer-events: auto;
}
.mavonengine-friends-add { display: flex; gap: 6px; }
.mavonengine-friends-add input { flex: 1; min-width: 0; padding: 5px 8px; }
.mavonengine-friends-status { min-height: 1.45em; margin: 4px 0 0; color: #ffd479; }
.mavonengine-friends-panel h3 { margin: 8px 0 2px; font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--friends-muted); }
.mavonengine-friends-panel ul { margin: 0; padding: 0; list-style: none; }
.mavonengine-friends-panel li { display: flex; align-items: center; gap: 6px; padding: 2px 0; }
.mavonengine-friends-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mavonengine-friends-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--friends-muted); opacity: .5; }
.mavonengine-friends-dot.online { background: var(--friends-online); opacity: 1; }
.mavonengine-friends-empty { color: var(--friends-muted); font-style: italic; }
`

const SECTIONS: { relation: Relation, title: string, actions: [FriendAction, string][] }[] = [
  {
    relation: 'incoming',
    title: 'Requests',
    actions: [
      ['accept', 'Accept'],
      ['decline', 'Decline'],
    ],
  },
  {
    relation: 'friend',
    title: 'Friends',
    actions: [
      ['remove', 'Remove'],
    ],
  },
  {
    relation: 'outgoing',
    title: 'Sent',
    actions: [
      ['cancel', 'Cancel'],
    ],
  },
  {
    relation: 'blocked',
    title: 'Blocked',
    actions: [
      ['unblock', 'Unblock'],
    ],
  },
]

/**
 * The friends list on screen: a button with the number of waiting requests, and a panel to add a player by name,
 * answer requests and see who is in the game. Plain DOM, so it works whatever the game's UI is built with.
 *
 * Names are put on the page as text, never as HTML.
 */
export default class FriendsPanel {
  readonly element: HTMLElement
  readonly button: HTMLButtonElement
  readonly panel: HTMLElement
  readonly input: HTMLInputElement
  readonly status: HTMLElement

  private document: Document
  private toggleKey: string
  private act: FriendsPanelOptions['act']
  private badge: HTMLElement
  private lists: HTMLElement

  constructor({ act, toggleKey = 'o', position = 'top-right', document: doc = document }: FriendsPanelOptions) {
    this.document = doc
    this.act = act
    this.toggleKey = toggleKey

    if (!doc.getElementById(STYLE_ID)) {
      const style = doc.createElement('style')
      style.id = STYLE_ID
      style.textContent = STYLE
      doc.head.appendChild(style)
    }

    this.element = doc.createElement('div')
    this.element.className = `mavonengine-friends ${POSITIONS.includes(position)
      ? position
      : 'top-right'}`

    this.button = doc.createElement('button')
    this.button.type = 'button'
    this.button.className = 'mavonengine-friends-toggle'
    this.button.title = `Friends (${toggleKey.toUpperCase()})`
    this.button.setAttribute('aria-expanded', 'false')
    this.badge = doc.createElement('span')
    this.badge.className = 'mavonengine-friends-badge'
    this.badge.hidden = true
    this.button.append('Friends', this.badge)
    this.button.addEventListener('click', () => this.toggle())

    this.panel = doc.createElement('div')
    this.panel.className = 'mavonengine-friends-panel'
    this.panel.hidden = true

    const form = doc.createElement('form')
    form.className = 'mavonengine-friends-add'
    this.input = doc.createElement('input')
    this.input.type = 'text'
    this.input.maxLength = MAX_NAME
    this.input.autocomplete = 'off'
    this.input.placeholder = 'Add a player by name'
    this.input.setAttribute('aria-label', 'Name of the player to add as a friend')
    const add = doc.createElement('button')
    add.type = 'submit'
    add.textContent = 'Add'
    form.append(this.input, add)
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      const name = this.input.value.trim()
      if (!name)
        return
      this.input.value = ''
      this.run('request', { name })
    })

    // What is typed here is for the list alone: the game's own key handlers on the window never see it
    for (const type of ['keydown', 'keyup', 'keypress'] as const) {
      this.input.addEventListener(type, (event) => {
        event.stopPropagation()
        if (type === 'keydown' && event.key === 'Escape')
          this.toggle(false)
      })
    }

    this.status = doc.createElement('p')
    this.status.className = 'mavonengine-friends-status'
    this.status.setAttribute('role', 'status')
    this.lists = doc.createElement('div')

    this.panel.append(form, this.status, this.lists)
    this.element.append(this.button, this.panel)
    doc.addEventListener('keydown', this.onDocumentKey)
    doc.body.appendChild(this.element)
    this.render([])
  }

  get open(): boolean {
    return !this.panel.hidden
  }

  toggle(open = !this.open): void {
    this.panel.hidden = !open
    this.button.setAttribute('aria-expanded', String(open))
    if (!open)
      this.input.blur()
  }

  /** The toggle key opens and closes it, unless something on the page is being typed in */
  private onDocumentKey = (event: KeyboardEvent) => {
    if (event.key.toLowerCase() !== this.toggleKey.toLowerCase() || event.repeat || event.ctrlKey || event.metaKey || event.altKey || this.element.hidden)
      return
    const active = this.document.activeElement as HTMLElement | null
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable))
      return
    event.preventDefault()
    this.toggle()
  }

  private run(action: FriendAction, target: FriendTarget) {
    this.status.textContent = ''
    this.act(action, target).catch((err) => {
      this.status.textContent = (err as Error)?.message ?? String(err)
    })
  }

  /** Show these entries, in place of what was shown */
  render(entries: readonly FriendEntry[]): void {
    const doc = this.document
    const requests = entries.filter(entry => entry.relation === 'incoming').length
    this.badge.textContent = String(requests)
    this.badge.hidden = requests === 0

    this.lists.replaceChildren()
    for (const { relation, title, actions } of SECTIONS) {
      const of = entries.filter(entry => entry.relation === relation)
        // Friends who are here first, then by name
        .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
      if (of.length === 0 && relation !== 'friend')
        continue

      const heading = doc.createElement('h3')
      heading.textContent = `${title} (${of.length})`
      const list = doc.createElement('ul')
      list.dataset.relation = relation
      if (of.length === 0) {
        const empty = doc.createElement('li')
        empty.className = 'mavonengine-friends-empty'
        empty.textContent = 'Nobody yet'
        list.append(empty)
      }

      for (const entry of of) {
        const item = doc.createElement('li')
        if (relation === 'friend') {
          const dot = doc.createElement('span')
          dot.className = `mavonengine-friends-dot${entry.online
            ? ' online'
            : ''}`
          dot.title = entry.online
            ? 'In the game'
            : 'Not in the game'
          item.append(dot)
        }
        const name = doc.createElement('span')
        name.className = 'mavonengine-friends-name'
        name.textContent = entry.name
        item.append(name)
        for (const [action, label] of actions) {
          const button = doc.createElement('button')
          button.type = 'button'
          button.textContent = label
          button.dataset.action = action
          button.setAttribute('aria-label', `${label} ${entry.name}`)
          button.addEventListener('click', () => this.run(action, { id: entry.id }))
          item.append(button)
        }
        list.append(item)
      }
      this.lists.append(heading, list)
    }
  }

  /** Take it off screen, e.g. while the editor is open */
  hide(): void {
    this.toggle(false)
    this.element.hidden = true
  }

  show(): void {
    this.element.hidden = false
  }

  destroy(): void {
    this.document.removeEventListener('keydown', this.onDocumentKey)
    this.element.remove()
  }
}
