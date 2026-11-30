import type { AmbientCgAsset, ImportedAsset, Resolution } from './shared'
import { RESOLUTIONS } from './shared'

/*
 * The editor panel, in plain DOM: the editor bundles its own React, so a plugin renders into the element it is given.
 * Everything it loads comes from the plugin's dev entry (`base`), which keeps ambientCG's answers and images.
 */

export interface PanelOptions {
  /** URL prefix of the dev entry, `devPluginBase(PACKAGE)` */
  base: string
  /** What the project has imported so far */
  imported(): ImportedAsset[]
  /** An import finished: load it into the running game */
  onImported(entry: ImportedAsset): Promise<void>
  /** Double-clicking a card opens a preview of it, once imported */
  preview?(entry: ImportedAsset): void
  /** Dropping a card on the viewport, when given */
  drop?: DropHandler<any>
  fetch?: typeof fetch
}

/**
 * What a card dropped on the viewport does. `target` runs right on the drop, so it sees what was under the cursor then;
 * `place` runs once the asset is imported and returns what to tell the user, throwing when it can't place it there
 */
export interface DropHandler<T> {
  canvas: HTMLElement
  target(clientX: number, clientY: number): T
  place(entry: ImportedAsset, target: T): string
}

/** The drag data of a card: `{ id }` as JSON */
export const DRAG_MIME = 'application/x-mavonengine-ambientcg'

/** Cards rendered at once; "Show more" adds as many again */
const PAGE = 120

const STYLE = `
.acg-root { display: flex; flex-direction: column; height: 100%; overflow: hidden; font-family: var(--font-ui); font-size: var(--font-size-sm, 11px); color: var(--text-primary, #e0e0e0); }
.acg-toolbar { display: flex; align-items: center; gap: 8px; padding: 6px 8px; flex-shrink: 0; flex-wrap: wrap; border-bottom: 1px solid var(--border-primary, #333); }
.acg-input, .acg-select { height: 22px; background: var(--bg-input, #1e1e1e); border: 1px solid var(--border-primary, #333); border-radius: 2px; color: var(--text-primary, #e0e0e0); font: inherit; padding: 0 6px; }
.acg-input { flex: 1; min-width: 120px; }
.acg-check { display: flex; align-items: center; gap: 4px; cursor: pointer; user-select: none; }
.acg-count { color: var(--text-muted, #666); }
.acg-status { padding: 4px 8px; color: var(--text-secondary, #888); flex-shrink: 0; }
.acg-status[data-error] { color: var(--accent-red, #f44747); }
.acg-grid { flex: 1; overflow-y: auto; display: grid; grid-template-columns: repeat(auto-fill, minmax(112px, 1fr)); gap: 8px; padding: 8px; align-content: start; }
.acg-card { position: relative; display: flex; flex-direction: column; gap: 4px; background: var(--bg-secondary, #222); border: 1px solid var(--border-subtle, #2a2a2a); border-radius: 4px; padding: 4px; }
.acg-card:hover { border-color: var(--border-active, #555); }
.acg-thumb { width: 100%; aspect-ratio: 1; object-fit: cover; border-radius: 2px; background: var(--bg-input, #1e1e1e); }
.acg-name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.acg-badge { position: absolute; top: 8px; left: 8px; background: var(--accent-green, #4ec9b0); color: #111; border-radius: 2px; padding: 0 4px; font-size: var(--font-size-xs, 10px); }
.acg-import { background: var(--accent-blue, #007acc); border: none; border-radius: 2px; color: #fff; font: inherit; padding: 3px 0; cursor: pointer; }
.acg-import:disabled { opacity: 0.6; cursor: default; }
.acg-more { grid-column: 1 / -1; justify-self: center; background: var(--bg-active, #3a3a3a); border: 1px solid var(--border-active, #555); border-radius: 2px; color: inherit; font: inherit; padding: 4px 12px; cursor: pointer; }
.acg-footer { padding: 4px 8px; color: var(--text-muted, #666); border-top: 1px solid var(--border-primary, #333); flex-shrink: 0; }
.acg-footer a { color: var(--text-secondary, #888); }
`

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {}, children: (Node | string)[] = []): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), props)
  element.append(...children)
  return element
}

/** Whether `asset` matches every word of `query` in its name, id, tags or categories */
export function matches(asset: AmbientCgAsset, query: string): boolean {
  const haystack = [
    asset.name,
    asset.id,
    asset.category,
    ...asset.tags,
  ].join(' ').toLowerCase()
  return query.toLowerCase().split(/\s+/).filter(Boolean).every(word => haystack.includes(word))
}

/** Render the panel into `container`. Returns its cleanup */
export function mountPanel(container: HTMLElement, options: PanelOptions): () => void {
  const fetchImpl = options.fetch ?? fetch
  let list: AmbientCgAsset[] | undefined
  const importing = new Set<string>()
  let shown = PAGE
  let disposed = false

  const style = el('style', { textContent: STYLE })
  const search = el('input', { className: 'acg-input', type: 'search', placeholder: 'Search name, tag or category' })
  const category = el('select', { className: 'acg-select', title: 'Category' })
  const resolution = el('select', { className: 'acg-select', title: 'Resolution to import' }, RESOLUTIONS.map(r => el('option', { value: r, textContent: r })))
  const count = el('span', { className: 'acg-count' })
  const onlyImported = el('input', { type: 'checkbox' })
  const onlyImportedLabel = el('label', { className: 'acg-check', title: 'Only what this project has imported' }, [onlyImported, 'Imported'])
  const status = el('div', { className: 'acg-status' })
  const grid = el('div', { className: 'acg-grid' })
  const footer = el('div', { className: 'acg-footer' }, [
    'Assets from ',
    el('a', {
      href: 'https://ambientcg.com',
      target: '_blank',
      rel: 'noopener',
      textContent: 'ambientCG.com',
    }),
    ', CC0. Thumbnails and downloads are cached in .mavonengine, imports go to public/ambientcg/',
  ])
  const root = el('div', { className: 'acg-root' }, [
    style,
    el('div', { className: 'acg-toolbar' }, [
      search,
      category,
      resolution,
      onlyImportedLabel,
      count,
    ]),
    status,
    grid,
    footer,
  ])
  container.append(root)

  const setStatus = (text: string, error = false) => {
    status.textContent = text
    status.hidden = !text
    status.toggleAttribute('data-error', error)
  }

  async function api<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetchImpl(`${options.base}${path}`, init)
    const body = await res.json().catch(() => ({})) as T & { error?: string }
    if (!res.ok)
      throw new Error(body.error ?? `The dev server answered ${res.status}`)
    return body
  }

  function filtered(): AmbientCgAsset[] {
    const imported = onlyImported.checked
      ? new Set(options.imported().map(entry => entry.id))
      : undefined
    return (list ?? []).filter(asset => (!imported || imported.has(asset.id)) && (!category.value || asset.category === category.value) && matches(asset, search.value))
  }

  function fillCategories() {
    const counts = new Map<string, number>()
    for (const asset of list ?? []) {
      if (asset.category)
        counts.set(asset.category, (counts.get(asset.category) ?? 0) + 1)
    }
    const current = category.value
    category.replaceChildren(
      el('option', { value: '', textContent: 'All categories' }),
      ...[...counts].sort(([a], [b]) => a.localeCompare(b)).map(([c, n]) => el('option', { value: c, textContent: `${c} (${n})` })),
    )
    category.value = counts.has(current)
      ? current
      : ''
  }

  function card(asset: AmbientCgAsset): HTMLElement {
    const imported = options.imported().find(entry => entry.id === asset.id)
    const button = el('button', {
      className: 'acg-import',
      type: 'button',
      disabled: importing.has(asset.id),
      textContent: importing.has(asset.id)
        ? 'Importing…'
        : imported
          ? `Reimport ${resolution.value}`
          : `Import ${resolution.value}`,
      title: 'Download the maps into the project and make a material graph for them',
    })
    button.addEventListener('click', () => void importAsset(asset))
    const hint = options.drop
      ? '\nDrag onto a primitive in the viewport to give it this material. Double-click to preview'
      : ''
    const element = el('div', {
      className: 'acg-card',
      title: `${asset.name}\n${asset.category}\nMaps: ${asset.maps.join(', ')}${hint}`,
      draggable: !!options.drop,
    }, [
      el('img', {
        className: 'acg-thumb',
        loading: 'lazy',
        alt: asset.name,
        src: `${options.base}thumbs/${asset.id}.png`,
      }),
      ...(imported
        ? [
            el('span', { className: 'acg-badge', textContent: `Imported ${imported.resolution}` }),
          ]
        : []),
      el('span', { className: 'acg-name', textContent: asset.name }),
      button,
    ])
    if (options.preview) {
      element.addEventListener('dblclick', (e) => {
        if ((e.target as HTMLElement).closest('button'))
          return
        void openPreview(asset)
      })
    }
    element.addEventListener('dragstart', (e) => {
      if (!e.dataTransfer)
        return
      e.dataTransfer.setData(DRAG_MIME, JSON.stringify({ id: asset.id }))
      e.dataTransfer.effectAllowed = 'copy'
    })
    return element
  }

  function render() {
    const shownList = filtered()
    count.textContent = list
      ? `${shownList.length} materials`
      : ''
    const cards = shownList.slice(0, shown).map(card)
    if (shownList.length > shown) {
      const more = el('button', { className: 'acg-more', type: 'button', textContent: `Show more (${shownList.length - shown} left)` })
      more.addEventListener('click', () => {
        shown += PAGE
        render()
      })
      cards.push(more)
    }
    grid.replaceChildren(...cards)
  }

  async function load() {
    setStatus('Loading ambientCG\'s materials…')
    try {
      const { assets } = await api<{ assets: AmbientCgAsset[] }>('assets')
      list = assets
      setStatus('')
    }
    catch (err) {
      setStatus(`Could not load the materials: ${(err as Error).message}`, true)
    }
    if (!disposed) {
      fillCategories()
      render()
    }
  }

  /** Import `asset`, and load it into the game. Undefined when it failed, which the status says */
  async function importAsset(asset: AmbientCgAsset): Promise<ImportedAsset | undefined> {
    const wanted = resolution.value as Resolution
    importing.add(asset.id)
    render()
    setStatus(`Importing ${asset.name} at ${wanted}…`)
    try {
      const { imported } = await api<{ imported: ImportedAsset & { graphCreated?: boolean } }>('import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: asset.id, resolution: wanted }),
      })
      await options.onImported(imported)
      const where = imported.graphCreated
        ? `with the material graph ${imported.graph}`
        : `keeping your material graph ${imported.graph}`
      setStatus(`Imported ${asset.name} at ${imported.resolution} ${where}`)
      return imported
    }
    catch (err) {
      setStatus(`Could not import ${asset.name}: ${(err as Error).message}`, true)
      return undefined
    }
    finally {
      importing.delete(asset.id)
      if (!disposed)
        render()
    }
  }

  search.addEventListener('input', () => {
    shown = PAGE
    render()
  })
  category.addEventListener('change', () => {
    shown = PAGE
    render()
  })
  resolution.addEventListener('change', render)
  onlyImported.addEventListener('change', () => {
    shown = PAGE
    render()
  })

  /** Preview an asset, importing it first when the project doesn't have it */
  async function openPreview(asset: AmbientCgAsset) {
    if (importing.has(asset.id))
      return
    const entry = options.imported().find(existing => existing.id === asset.id)
      ?? await importAsset(asset)
    if (entry && !disposed)
      options.preview?.(entry)
  }

  /** The card's data, when what is dragged is one */
  function dragged(e: DragEvent): { id: string } | undefined {
    if (!e.dataTransfer?.types.includes(DRAG_MIME))
      return undefined
    try {
      const data = JSON.parse(e.dataTransfer.getData(DRAG_MIME)) as { id?: unknown }
      if (typeof data.id === 'string')
        return { id: data.id }
    }
    catch {}
    return undefined
  }

  function onDragOver(e: DragEvent) {
    // The data itself can't be read until the drop
    if (!e.dataTransfer?.types.includes(DRAG_MIME))
      return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }

  async function onDrop(e: DragEvent) {
    const drop = options.drop
    const card = dragged(e)
    if (!drop || !card)
      return
    e.preventDefault()
    const target = drop.target(e.clientX, e.clientY)
    const asset = list?.find(a => a.id === card.id)
    if (!asset || importing.has(asset.id))
      return

    // Already imported: placed as it is, at the resolution it has
    const entry = options.imported().find(existing => existing.id === asset.id)
      ?? await importAsset(asset)
    if (!entry || disposed)
      return
    try {
      setStatus(drop.place(entry, target))
    }
    catch (err) {
      setStatus((err as Error).message, true)
    }
  }

  const dropListener = (e: DragEvent) => void onDrop(e)
  options.drop?.canvas.addEventListener('dragover', onDragOver)
  options.drop?.canvas.addEventListener('drop', dropListener)

  setStatus('')
  render()
  void load()

  return () => {
    disposed = true
    options.drop?.canvas.removeEventListener('dragover', onDragOver)
    options.drop?.canvas.removeEventListener('drop', dropListener)
    root.remove()
  }
}
