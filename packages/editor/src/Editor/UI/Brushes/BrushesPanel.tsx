import type { BrushDefinition, BrushOption } from '@mavonengine/core/Brushes/BrushRegistry'
import type { VegetationEntry, VegetationGroup } from '@mavonengine/core/Prefab/Foliage/vegetationGroupData'
import type { ScaleMode, ScatterBrush, ScatterBrushEntry } from '@mavonengine/core/Scatter/scatterBrush'
import type { ScatterColliderShape } from '@mavonengine/core/Scatter/scatterData'
import type Terrain from '@mavonengine/core/Terrain/Terrain'
import type { CSSProperties, ReactNode } from 'react'
import type { Object3D } from 'three'
import type { ListedScatterBrush } from '../../Brushes/brushFiles'
import type BrushTool from '../../Brushes/BrushTool'
import { getBrushes, subscribeBrushes } from '@mavonengine/core/Brushes/BrushRegistry'
import { materialGraphs } from '@mavonengine/core/Graph/Material/MaterialGraphs'
import { modelPieces } from '@mavonengine/core/Prefab/Foliage/modelPieces'
import { defaultVegetationEntry, VEGETATION_NAME_RE } from '@mavonengine/core/Prefab/Foliage/vegetationGroupData'
import { applyVegetationGroup, groupKind, registerVegetationGroup, unregisterVegetationGroup } from '@mavonengine/core/Prefab/Foliage/vegetationGroups'
import { BRUSH_NAME_RE, defaultBrushEntry, LOD_PIXELS_MAX, LOD_PIXELS_MIN, LOD_SCALE_MAX, LOD_SCALE_MIN } from '@mavonengine/core/Scatter/scatterBrush'
import { instanceCount } from '@mavonengine/core/Scatter/scatterData'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { deleteScatterBrush, fetchScatterBrushes, saveScatterBrush } from '../../Brushes/brushFiles'
import { deleteVegetationGroup, loadVegetationGroups, saveVegetationGroup } from '../../Brushes/vegetationFiles'
import ModelLodControl from '../Assets/ModelLodControl'
import styles from './BrushesPanel.module.css'

/* ── hooks ─────────────────────────────────────────── */

function useBrushTool(): BrushTool | undefined {
  const tool = (window.Game.editor as { brushes?: BrushTool } | undefined)?.brushes
  const subscribe = useCallback((listener: () => void) => {
    tool?.on('changed', listener)
    window.Game.editor?.on('sceneChanged', listener)
    window.Game.editor?.on('objectSelected', listener)
    return () => {
      tool?.off('changed', listener)
      window.Game.editor?.off('sceneChanged', listener)
      window.Game.editor?.off('objectSelected', listener)
    }
  }, [tool])
  useSyncExternalStore(subscribe, () => `${tool?.version}:${window.Game.activeScene?.getEntries().length}:${tool?.terrain()?.id}`)
  return tool
}

// A new array only when the brushes change, as useSyncExternalStore needs
let brushesSnapshot = getBrushes()
subscribeBrushes(() => {
  brushesSnapshot = getBrushes()
})
function useBrushes() {
  return useSyncExternalStore(subscribeBrushes, () => brushesSnapshot)
}

function useMaterialGraphs() {
  const [, setVersion] = useState(0)
  useEffect(() => {
    void materialGraphs.refreshList()
    return materialGraphs.subscribe(() => setVersion(v => v + 1))
  }, [])
  return materialGraphs.list.filter(graph => graph.kind === 'material' && !graph.function)
}

/** The gltf models among the loaded resources, by resource name */
function modelNames(): string[] {
  return Object.entries(window.Game.resources.items)
    .filter(([, item]) => !!item && typeof item === 'object' && 'scene' in item)
    .map(([name]) => name)
    .sort()
}

/* ── small inputs ──────────────────────────────────── */

function Row({ label, children }: { label: string, children: ReactNode }) {
  return (
    <label className={styles.row}>
      <span className={styles.label}>{label}</span>
      {children}
    </label>
  )
}

function NumberInput({ value, onChange, step = 0.1, min, max }: { value: number, onChange(v: number): void, step?: number, min?: number, max?: number }) {
  return (
    <input
      className={styles.number}
      type="number"
      step={step}
      min={min}
      max={max}
      defaultValue={value}
      key={value}
      onBlur={(e) => {
        const v = Number.parseFloat(e.target.value)
        if (!Number.isNaN(v))
          onChange(v)
      }}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter')
          (e.target as HTMLInputElement).blur()
      }}
    />
  )
}

function Slider({ label, value, min, max, step, onChange }: { label: string, value: number, min: number, max: number, step: number, onChange(v: number): void }) {
  return (
    <Row label={label}>
      <input
        className={styles.slider}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        style={{ '--fill': `${max > min
          ? Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100))
          : 0}%` } as CSSProperties}
        onChange={e => onChange(Number(e.target.value))}
      />
      <NumberInput value={value} step={step} min={min} max={max} onChange={onChange} />
    </Row>
  )
}

function RangeRow({ label, value, step, onChange }: { label: string, value: [number, number], step?: number, onChange(v: [number, number]): void }) {
  return (
    <Row label={label}>
      <NumberInput value={value[0]} step={step} onChange={v => onChange([v, value[1]])} />
      <span className={styles.dash}>–</span>
      <NumberInput value={value[1]} step={step} onChange={v => onChange([value[0], v])} />
    </Row>
  )
}

/**
 * An entry's Auto LOD settings: how far away its detail holds, how many pixels a coarser level may move the surface,
 * and the model's own cap on its triangles (shared by everything using the model, as in the asset preview)
 */
function AutoLodSettings({ model, lodScale, lodErrorPixels, onChange }: {
  model: string
  lodScale?: number
  lodErrorPixels?: number
  onChange(changes: { lodScale?: number, lodErrorPixels?: number }): void
}) {
  // Undefined at the default 1, so it's left out of the file
  const value = (v: number) => v === 1
    ? undefined
    : v
  const scene = (window.Game.resources.items[model] as { scene?: Object3D } | undefined)?.scene
  return (
    <>
      <Slider
        label="LOD distance"
        value={lodScale ?? 1}
        min={LOD_SCALE_MIN}
        max={LOD_SCALE_MAX}
        step={0.05}
        onChange={v => onChange({
          lodScale: value(v),
        })}
      />
      <Slider
        label="LOD error (px)"
        value={lodErrorPixels ?? 1}
        min={LOD_PIXELS_MIN}
        max={LOD_PIXELS_MAX}
        step={0.25}
        onChange={v => onChange({
          lodErrorPixels: value(v),
        })}
      />
      {scene && <ModelLodControl resource={model} model={scene} />}
    </>
  )
}

function Check({ label, checked, onChange }: { label: string, checked: boolean, onChange(v: boolean): void }) {
  return (
    <label className={styles.check}>
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />
      {label}
    </label>
  )
}

function Section({ title, children, actions, card }: { title: string, children: ReactNode, actions?: ReactNode, card?: boolean }) {
  return (
    <div className={`${styles.section}${card
      ? ` ${styles.card}`
      : ''}`}
    >
      <div className={styles.sectionHeader}>
        <span>{title}</span>
        {actions}
      </div>
      {children}
    </div>
  )
}

function Icon({ paths }: { paths?: string[] }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      {(paths ?? ['M12 12a6 6 0 1 0 0-.1']).map((d, i) => <path key={i} d={d} />)}
    </svg>
  )
}

/* ── brush options ─────────────────────────────────── */

function OptionField({ option, value, onChange }: { option: BrushOption, value: unknown, onChange(v: unknown): void }) {
  switch (option.type) {
    case 'slider':
      return <Slider label={option.label} value={Number(value ?? option.default)} min={option.min} max={option.max} step={option.step} onChange={onChange} />
    case 'checkbox':
      return <Check label={option.label} checked={Boolean(value ?? option.default)} onChange={onChange} />
    case 'select':
      return (
        <Row label={option.label}>
          <select className={styles.select} value={String(value ?? option.default)} onChange={e => onChange(e.target.value)}>
            {option.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </Row>
      )
  }
}

/* ── terrain layers ────────────────────────────────── */

function TerrainLayers({ tool, terrain }: { tool: BrushTool, terrain: Terrain }) {
  const graphs = useMaterialGraphs()
  const layers = terrain.layers
  const active = Math.min(tool.settings.paintLayer, Math.max(0, layers.length - 1))
  const changed = () => {
    tool.sceneChanged()
    tool.setSettings({})
  }

  const fill = () => {
    const before = terrain.splat.maps.map(m => m.slice())
    terrain.splat.fill(active)
    terrain.splatChanged()
    const after = terrain.splat.maps.map(m => m.slice())
    const put = (maps: Uint8Array[]) => {
      maps.forEach((m, i) => terrain.splat.maps[i]?.set(m))
      terrain.splatChanged()
    }
    tool.pushUndo('Fill', {
      undo: () => put(before),
      redo: () => put(after),
    })
  }

  return (
    <Section
      title="Layers"
      actions={layers.length > 0 && <button className={styles.small} onClick={fill} title="Cover the whole terrain with the selected layer">Fill</button>}
    >
      {layers.map((layer, i) => (
        <div
          key={i}
          className={`${styles.layer}${i === active
            ? ` ${styles.layerActive}`
            : ''}`}
          onClick={() => tool.setSettings({ paintLayer: i })}
        >
          <span className={styles.layerIndex}>{i + 1}</span>
          <select
            className={styles.select}
            value={layer.graph}
            onClick={e => e.stopPropagation()}
            onChange={(e) => {
              terrain.setLayer(i, { graph: e.target.value })
              changed()
            }}
          >
            {[
              ...new Set([
                layer.graph,
                ...graphs.map(g => g.name),
              ]),
            ].map(name => <option key={name} value={name}>{name}</option>)}
          </select>
          <span title="Tiling: times the textures repeat across the terrain">
            <NumberInput
              value={layer.tiling}
              step={1}
              min={0.01}
              onChange={(v) => {
                terrain.setLayer(i, { tiling: v })
                changed()
              }}
            />
          </span>
          <button
            className={styles.icon}
            title="Remove layer"
            onClick={(e) => {
              e.stopPropagation()
              terrain.removeLayer(i)
              changed()
            }}
          >
            ×
          </button>
        </div>
      ))}
      {layers.length < 8 && (
        <select
          className={styles.select}
          value=""
          onChange={(e) => {
            if (!e.target.value)
              return
            terrain.addLayer(e.target.value)
            tool.setSettings({ paintLayer: terrain.layers.length - 1 })
            tool.sceneChanged()
          }}
        >
          <option value="">+ Add layer (material graph)…</option>
          {graphs.map(g => <option key={g.name} value={g.name}>{g.name}</option>)}
        </select>
      )}
      {!layers.length && <p className={styles.hint}>Add a material graph as the first layer. It covers the whole terrain; paint the next ones on top.</p>}
    </Section>
  )
}

/* ── scatter brush editor ──────────────────────────── */

const SHAPES: ScatterColliderShape[] = ['box', 'cylinder', 'sphere', 'none']
const SCALE_MODES: ScaleMode[] = ['uniform', 'free', 'lockXZ']

function EntryEditor({ entry, layerGraphs, readOnly, onChange, onRemove }: {
  entry: ScatterBrushEntry
  layerGraphs: string[]
  readOnly: boolean
  onChange(e: ScatterBrushEntry): void
  onRemove(): void
}) {
  const [open, setOpen] = useState(false)
  const set = (changes: Partial<ScatterBrushEntry>) => onChange({
    ...entry,
    ...changes,
  })
  return (
    <div className={styles.entry}>
      <div className={styles.entryHeader} onClick={() => setOpen(!open)}>
        <span className={styles.arrow}>{open ? '▾' : '▸'}</span>
        <span className={styles.entryName}>{entry.asset}</span>
        <span className={styles.muted}>
          {entry.density}
          /100m²
        </span>
        {!readOnly && (
          <button
            className={styles.icon}
            title="Remove asset"
            onClick={(e) => {
              e.stopPropagation()
              onRemove()
            }}
          >
            ×
          </button>
        )}
      </div>
      {open && (
        <fieldset className={styles.entryBody} disabled={readOnly}>
          <Row label="asset">
            <select className={styles.select} value={entry.asset} onChange={e => set({ asset: e.target.value })}>
              {[
                ...new Set([
                  entry.asset,
                  ...modelNames(),
                ]),
              ].map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </Row>
          <Row label="weight"><NumberInput value={entry.weight} min={0} onChange={v => set({ weight: v })} /></Row>
          <Row label="density"><NumberInput value={entry.density} min={0} onChange={v => set({ density: v })} /></Row>
          <Row label="spacing (m)"><NumberInput value={entry.minSpacing} min={0} onChange={v => set({ minSpacing: v })} /></Row>
          <Row label="scale">
            <NumberInput
              value={entry.scale.min}
              step={0.05}
              onChange={v => set({
                scale: { ...entry.scale, min: v },
              })}
            />
            <span className={styles.dash}>–</span>
            <NumberInput
              value={entry.scale.max}
              step={0.05}
              onChange={v => set({
                scale: { ...entry.scale, max: v },
              })}
            />
          </Row>
          <Row label="scale mode">
            <select
              className={styles.select}
              value={entry.scale.mode}
              onChange={e => set({
                scale: { ...entry.scale, mode: e.target.value as ScaleMode },
              })}
            >
              {SCALE_MODES.map(m => <option key={m} value={m}>{m}</option>)}
            </select>
          </Row>
          <Check label="random yaw" checked={entry.randomYaw} onChange={v => set({ randomYaw: v })} />
          <Slider label="random pitch °" value={entry.randomPitch} min={0} max={90} step={1} onChange={v => set({ randomPitch: v })} />
          <Slider label="align to normal" value={entry.alignToNormal} min={0} max={1} step={0.05} onChange={v => set({ alignToNormal: v })} />
          <Slider label="wind (vegetation)" value={entry.wind ?? 0} min={0} max={3} step={0.05} onChange={v => set({ wind: v })} />
          <RangeRow label="slope °" value={entry.slope} step={1} onChange={v => set({ slope: v })} />
          <RangeRow label="height (m)" value={entry.height} onChange={v => set({ height: v })} />
          <RangeRow label="z offset (m)" value={entry.zOffset} step={0.05} onChange={v => set({ zOffset: v })} />
          <Row label="only on layer">
            <select
              className={styles.select}
              value={entry.layerFilter?.graph ?? ''}
              onChange={e => set({
                layerFilter: e.target.value
                  ? { graph: e.target.value, minWeight: entry.layerFilter?.minWeight ?? 0.5 }
                  : undefined,
              })}
            >
              <option value="">Any ground</option>
              {[
                ...new Set([
                  ...(entry.layerFilter
                    ? [entry.layerFilter.graph]
                    : []),
                  ...layerGraphs,
                ]),
              ].map(g => <option key={g} value={g}>{g}</option>)}
            </select>
          </Row>
          {entry.layerFilter && (
            <Slider
              label="min. coverage"
              value={entry.layerFilter.minWeight}
              min={0}
              max={1}
              step={0.05}
              onChange={v => set({
                layerFilter: { ...entry.layerFilter!, minWeight: v },
              })}
            />
          )}
          <Check label="collision (multiplayer)" checked={entry.collision} onChange={v => set({ collision: v })} />
          {entry.collision && (
            <Row label="collider">
              <select
                className={styles.select}
                value={entry.collider.shape}
                onChange={e => set({
                  collider: { ...entry.collider, shape: e.target.value as ScatterColliderShape },
                })}
              >
                {SHAPES.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
              <span title="Part of the model's bounds the collider fills, e.g. 0.2 for a tree's trunk">
                <NumberInput
                  value={entry.collider.fit}
                  step={0.05}
                  min={0.01}
                  max={2}
                  onChange={v => set({
                    collider: { ...entry.collider, fit: v },
                  })}
                />
              </span>
            </Row>
          )}
          <Check label="cast shadow" checked={entry.castShadow} onChange={v => set({ castShadow: v })} />
          <Check label="receive shadow" checked={entry.receiveShadow} onChange={v => set({ receiveShadow: v })} />
          <Check label="Auto LOD (fewer triangles far away)" checked={entry.autoLod === true} onChange={v => set({ autoLod: v })} />
          {entry.autoLod && <AutoLodSettings model={entry.asset} lodScale={entry.lodScale} lodErrorPixels={entry.lodErrorPixels} onChange={set} />}
        </fieldset>
      )}
    </div>
  )
}

function ScatterBrushes({ tool }: { tool: BrushTool }) {
  const [brushes, setBrushes] = useState<ListedScatterBrush[]>([])
  const [dirty, setDirty] = useState(false)
  const [error, setError] = useState<string>()
  /** Asking for a name: of a new brush, or of a copy of a plugin's */
  const [naming, setNaming] = useState<{ kind: 'new' | 'copy', name: string }>()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const current = tool.scatterBrush as ListedScatterBrush | undefined
  const readOnly = !!current?.plugin
  const layerGraphs = tool.terrain()?.layers.map(l => l.graph) ?? []

  const reload = useCallback(async (select?: string) => {
    const list = await fetchScatterBrushes()
    setBrushes(list)
    const name = select ?? tool.scatterBrush?.name
    tool.setScatterBrush(list.find(b => b.name === name) ?? tool.scatterBrush ?? list[0])
  }, [tool])

  useEffect(() => {
    void reload()
  }, [reload])

  const edit = (brush: ScatterBrush) => {
    tool.setScatterBrush(brush)
    setDirty(true)
    // What is already painted with these assets follows the brush's settings (shadows, collision) right away
    const layer = tool.scatterLayer()
    if (layer && brush.entries.map(entry => layer.applyEntry(entry)).some(Boolean))
      tool.sceneChanged()
  }

  const save = async (brush = current) => {
    if (!brush)
      return
    try {
      await saveScatterBrush(brush)
      setDirty(false)
      setError(undefined)
      await reload(brush.name)
    }
    catch (err) {
      setError((err as Error).message)
    }
  }

  const finishNaming = () => {
    if (!naming)
      return
    const { kind, name } = naming
    if (!BRUSH_NAME_RE.test(name)) {
      setError(`"${name}" is not a valid name: use letters, digits, - and _`)
      return
    }
    setNaming(undefined)
    if (kind === 'copy' && current) {
      void save({ ...current, name, plugin: undefined } as ScatterBrush)
      return
    }
    const first = modelNames()[0]
    void save({
      version: 1,
      kind: 'scatter',
      name,
      entries: first
        ? [
            defaultBrushEntry(first),
          ]
        : [],
    })
  }

  return (
    <Section
      title="Scatter brush"
      actions={(
        <span className={styles.actions}>
          <button className={styles.small} onClick={() => setNaming({ kind: 'new', name: 'forest' })}>New</button>
          {readOnly && (
            <button
              className={styles.small}
              onClick={() => setNaming({
                kind: 'copy',
                name: current!.name.split(':').pop()!,
              })}
              title="Plugins' brushes are read only: copy it into the project to change it"
            >
              Copy
            </button>
          )}
          {current && !readOnly && <button className={styles.small} disabled={!dirty} onClick={() => void save()}>Save</button>}
          {current && !readOnly && (
            <button
              className={styles.small}
              title={`Delete brushes/${current.name}.brush.json`}
              onBlur={() => setConfirmDelete(false)}
              onClick={() => {
                // A second click deletes
                if (!confirmDelete) {
                  setConfirmDelete(true)
                  return
                }
                setConfirmDelete(false)
                void deleteScatterBrush(current.name).then(() => {
                  tool.setScatterBrush(undefined)
                  return reload()
                })
              }}
            >
              {confirmDelete
                ? 'Sure?'
                : 'Delete'}
            </button>
          )}
        </span>
      )}
    >
      {naming && (
        <div className={styles.row}>
          <input
            className={styles.select}
            autoFocus
            value={naming.name}
            placeholder="brush name"
            onChange={e => setNaming({ ...naming, name: e.target.value })}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter')
                finishNaming()
              if (e.key === 'Escape')
                setNaming(undefined)
            }}
          />
          <button className={styles.small} onClick={finishNaming}>
            {naming.kind === 'new'
              ? 'Create'
              : 'Copy'}
          </button>
          <button className={styles.small} onClick={() => setNaming(undefined)}>Cancel</button>
        </div>
      )}
      <select
        className={styles.select}
        value={current?.name ?? ''}
        onChange={(e) => {
          tool.setScatterBrush(brushes.find(b => b.name === e.target.value))
          setDirty(false)
        }}
      >
        {!current && <option value="">No scatter brush yet</option>}
        {current && !brushes.some(b => b.name === current.name) && (
          <option value={current.name}>
            {current.name}
            {' '}
            (unsaved)
          </option>
        )}
        {brushes.map(b => (
          <option key={b.name} value={b.name}>
            {b.plugin
              ? `${b.name} (plugin)`
              : b.name}
          </option>
        ))}
      </select>
      {error && <p className={styles.error}>{error}</p>}
      {current?.entries.map((entry, i) => (
        <EntryEditor
          key={i}
          entry={entry}
          layerGraphs={layerGraphs}
          readOnly={readOnly}
          onChange={e => edit({
            ...current,
            entries: current.entries.map((old, j) => j === i
              ? e
              : old),
          })}
          onRemove={() => edit({
            ...current,
            entries: current.entries.filter((_, j) => j !== i),
          })}
        />
      ))}
      {current && !readOnly && (
        <select
          className={styles.select}
          value=""
          onChange={e => e.target.value && edit({
            ...current,
            entries: [
              ...current.entries,
              defaultBrushEntry(e.target.value),
            ],
          })}
        >
          <option value="">+ Add asset (model)…</option>
          {modelNames().map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      )}
      {current && !modelNames().length && <p className={styles.hint}>No models are loaded. Import one, e.g. from Poly Haven, to paint it.</p>}
    </Section>
  )
}

function ScatterLayerGroups({ tool }: { tool: BrushTool }) {
  const layer = tool.scatterLayer()
  if (!layer?.groups.length)
    return null
  return (
    <Section title="Painted assets">
      <Check
        label="collision for all"
        checked={layer.props.collision}
        onChange={(v) => {
          layer.setCollision(v)
          tool.sceneChanged()
          tool.setSettings({})
        }}
      />
      {layer.groups.map(group => (
        <div key={group.asset} className={styles.group}>
          <span className={styles.entryName}>{group.asset}</span>
          <span className={styles.muted}>{instanceCount(group)}</span>
          <Check
            label="collides"
            checked={group.collision}
            onChange={(v) => {
              layer.setGroup(group.asset, { collision: v })
              tool.sceneChanged()
              tool.setSettings({})
            }}
          />
        </div>
      ))}
    </Section>
  )
}

/* ── vegetation groups ─────────────────────────────── */

const VEGETATION_BRUSHES = ['vegetation.paint', 'vegetation.erase']

/** The model a drag carries: one of the loaded models, from the asset list or an asset plugin's card once imported */
function draggedModel(data: DataTransfer): string | undefined {
  const models = modelNames()
  for (const type of ['application/mavonengine-resource', 'text/plain']) {
    const name = data.getData(type)
    if (name && models.includes(name))
      return name
  }
  // An asset plugin's card (Poly Haven, ambientCG): { id, kind }, loaded as a resource named <source>_<id>
  for (const type of data.types) {
    if (!type.startsWith('application/x-mavonengine-'))
      continue
    try {
      const { id } = JSON.parse(data.getData(type)) as { id?: string }
      const found = id && models.find(name => name.endsWith(`_${id}`))
      if (found)
        return found
    }
    catch {
      // Not a card
    }
  }
  return undefined
}

/** How many pieces a loaded model has to split into, 0 when it's one */
function pieceCount(model: string): number {
  const item = window.Game.resources.items[model] as { scene?: Object3D } | undefined
  return item?.scene
    ? modelPieces(item.scene).length
    : 0
}

function VegetationEntryEditor({ entry, onChange, onRemove }: {
  entry: VegetationEntry
  onChange(e: VegetationEntry): void
  onRemove(): void
}) {
  const [open, setOpen] = useState(false)
  const set = (changes: Partial<VegetationEntry>) => onChange({
    ...entry,
    ...changes,
  })
  return (
    <div className={styles.entry}>
      <div className={styles.entryHeader} onClick={() => setOpen(!open)}>
        <span className={styles.arrow}>{open ? '▾' : '▸'}</span>
        <span className={styles.entryName}>{entry.model}</span>
        <span className={styles.muted}>
          {entry.split && 'split · '}
          {entry.countPer100m2}
          /100m²
        </span>
        <button
          className={styles.icon}
          title="Remove from the group"
          onClick={(e) => {
            e.stopPropagation()
            onRemove()
          }}
        >
          ×
        </button>
      </div>
      {open && (
        <fieldset className={styles.entryBody}>
          <Row label="model">
            <select className={styles.select} value={entry.model} onChange={e => set({ model: e.target.value })}>
              {[
                ...new Set([
                  entry.model,
                  ...modelNames(),
                ]),
              ].map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </Row>
          {pieceCount(entry.model) > 0 && (
            <Check
              label={`separate plants (${pieceCount(entry.model)} pieces)`}
              checked={entry.split}
              onChange={v => set({ split: v })}
            />
          )}
          <Row label="per 100 m²"><NumberInput value={entry.countPer100m2} min={0} max={5000} step={1} onChange={v => set({ countPer100m2: v })} /></Row>
          <RangeRow label="scale" value={entry.scale} step={0.05} onChange={v => set({ scale: v })} />
          <Check label="random yaw" checked={entry.randomYaw} onChange={v => set({ randomYaw: v })} />
          <Slider label="align to slope" value={entry.alignToNormal} min={0} max={1} step={0.05} onChange={v => set({ alignToNormal: v })} />
          <RangeRow label="slope °" value={entry.slope} step={1} onChange={v => set({ slope: v })} />
          <Slider label="sink (m)" value={entry.sink} min={-1} max={2} step={0.01} onChange={v => set({ sink: v })} />
          <Slider label="wind" value={entry.wind} min={0} max={3} step={0.05} onChange={v => set({ wind: v })} />
          <Slider label="all out to (m)" value={entry.lodDistance} min={0} max={entry.maxDistance} step={1} onChange={v => set({ lodDistance: v })} />
          <Slider
            label="max distance (m)"
            value={entry.maxDistance}
            min={5}
            max={2000}
            step={5}
            onChange={v => set({
              maxDistance: v,
              lodDistance: Math.min(entry.lodDistance, v),
            })}
          />
          <Check label="cast shadow" checked={entry.castShadow} onChange={v => set({ castShadow: v })} />
          <Check label="receive shadow" checked={entry.receiveShadow} onChange={v => set({ receiveShadow: v })} />
          <Check label="Auto LOD (fewer triangles far away)" checked={entry.autoLod === true} onChange={v => set({ autoLod: v })} />
          {entry.autoLod && <AutoLodSettings model={entry.model} lodScale={entry.lodScale} lodErrorPixels={entry.lodErrorPixels} onChange={set} />}
        </fieldset>
      )}
    </div>
  )
}

/**
 * The project's vegetation groups: models put together to paint with the Vegetation brushes, each with how it grows.
 * Picking one paints it; changes apply to what's painted with it right away, Save writes the file
 */
/** Milliseconds after the last edit of a vegetation group that it's saved */
const AUTOSAVE_DELAY = 500

function VegetationGroups({ tool }: { tool: BrushTool }) {
  const [groups, setGroups] = useState<VegetationGroup[]>([])
  const [dirty, setDirty] = useState<Set<string>>(() => new Set())
  const [error, setError] = useState<string>()
  const [naming, setNaming] = useState<string>()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [dropping, setDropping] = useState(false)
  /** A model of several pieces being added: whether to split it is asked first */
  const [asking, setAsking] = useState<{ model: string, pieces: number }>()

  const kind = String(tool.options('vegetation.paint').kind ?? '')
  const current = groups.find(g => groupKind(g.name) === kind)

  const pick = (name: string | undefined) => {
    for (const brush of VEGETATION_BRUSHES) {
      tool.setOption(brush, 'kind', name === undefined
        ? 'Grass'
        : groupKind(name))
    }
  }

  const reload = useCallback(async () => {
    const list = await loadVegetationGroups()
    setGroups(list)
    return list
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const save = async (group = current) => {
    if (!group)
      return
    try {
      await saveVegetationGroup(group)
      setDirty((d) => {
        const next = new Set(d)
        next.delete(group.name)
        return next
      })
      setError(undefined)
    }
    catch (err) {
      setError((err as Error).message)
    }
  }

  /** Edits waiting to be saved, by group: saved a moment after the last one, or when the panel goes */
  const pending = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>, group: VegetationGroup }>())

  const edit = (group: VegetationGroup) => {
    setGroups(list => list.map(g => g.name === group.name
      ? group
      : g))
    setDirty(d => new Set(d).add(group.name))
    registerVegetationGroup(group)
    // What's painted with it follows right away
    const scene = window.Game.activeScene
    if (scene && applyVegetationGroup(scene, group))
      tool.sceneChanged()
    // Saved on its own, so nothing dragged in is lost when the panel reloads the groups from disk
    clearTimeout(pending.current.get(group.name)?.timer)
    pending.current.set(group.name, {
      group,
      timer: setTimeout(() => {
        pending.current.delete(group.name)
        void save(group)
      }, AUTOSAVE_DELAY),
    })
  }

  // Leaving the panel: what's still waiting is saved now
  useEffect(() => {
    const waiting = pending.current
    return () => {
      for (const { timer, group } of waiting.values()) {
        clearTimeout(timer)
        void saveVegetationGroup(group).catch(err => console.warn(`Could not save vegetation group ${group.name}:`, err))
      }
      waiting.clear()
    }
  }, [])

  const create = () => {
    const name = naming?.trim() ?? ''
    if (!VEGETATION_NAME_RE.test(name)) {
      setError(`"${name}" is not a valid name: use letters, digits, - and _`)
      return
    }
    if (groups.some(g => g.name === name)) {
      setError(`There is a group "${name}" already`)
      return
    }
    setNaming(undefined)
    const group: VegetationGroup = {
      version: 1,
      kind: 'vegetation',
      name,
      entries: [],
    }
    setGroups(list => [...list, group])
    registerVegetationGroup(group)
    pick(name)
    void save(group)
  }

  const addModel = (model: string, split?: boolean) => {
    if (!current)
      return
    const pieces = pieceCount(model)
    if (pieces > 0 && split === undefined) {
      setAsking({ model, pieces })
      return
    }
    setAsking(undefined)
    edit({
      ...current,
      entries: [
        ...current.entries,
        defaultVegetationEntry(model, !!split),
      ],
    })
  }

  return (
    <Section
      title="Vegetation groups"
      actions={(
        <span className={styles.actions}>
          <button className={styles.small} onClick={() => setNaming('meadow')}>New</button>
          {current && <button className={styles.small} disabled={!dirty.has(current.name)} onClick={() => void save()}>Save</button>}
          {current && (
            <button
              className={styles.small}
              title={`Delete vegetation/${current.name}.vegetation.json (what's painted with it stays)`}
              onBlur={() => setConfirmDelete(false)}
              onClick={() => {
                // A second click deletes
                if (!confirmDelete) {
                  setConfirmDelete(true)
                  return
                }
                setConfirmDelete(false)
                const name = current.name
                void deleteVegetationGroup(name).then(() => {
                  unregisterVegetationGroup(name)
                  setGroups(list => list.filter(g => g.name !== name))
                  pick(undefined)
                })
              }}
            >
              {confirmDelete
                ? 'Sure?'
                : 'Delete'}
            </button>
          )}
        </span>
      )}
    >
      {naming !== undefined && (
        <div className={styles.row}>
          <input
            className={styles.select}
            autoFocus
            value={naming}
            placeholder="group name"
            onChange={e => setNaming(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter')
                create()
              if (e.key === 'Escape')
                setNaming(undefined)
            }}
          />
          <button className={styles.small} onClick={create}>Create</button>
          <button className={styles.small} onClick={() => setNaming(undefined)}>Cancel</button>
        </div>
      )}
      <select
        className={styles.select}
        value={current?.name ?? ''}
        onChange={e => pick(e.target.value || undefined)}
      >
        <option value="">Grass (no group)</option>
        {groups.map(g => (
          <option key={g.name} value={g.name}>
            {g.name}
            {dirty.has(g.name)
              ? ' •'
              : ''}
          </option>
        ))}
      </select>
      {error && <p className={styles.error}>{error}</p>}
      {current?.entries.map((entry, i) => (
        <VegetationEntryEditor
          key={i}
          entry={entry}
          onChange={e => edit({
            ...current,
            entries: current.entries.map((old, j) => j === i
              ? e
              : old),
          })}
          onRemove={() => edit({
            ...current,
            entries: current.entries.filter((_, j) => j !== i),
          })}
        />
      ))}
      {current && (
        <>
          {asking && (
            <div className={styles.card}>
              <p className={styles.hint}>
                <b>{asking.model}</b>
                {' '}
                has
                {' '}
                {asking.pieces}
                {' '}
                pieces. Paint them as separate plants, each picked at random (a pack of grass clumps), or keep the model
                whole (a tree's trunk and leaves)?
              </p>
              <div className={styles.row}>
                <button className={styles.small} onClick={() => addModel(asking.model, true)}>Separate plants</button>
                <button className={styles.small} onClick={() => addModel(asking.model, false)}>Keep whole</button>
                <button className={styles.small} onClick={() => setAsking(undefined)}>Cancel</button>
              </div>
            </div>
          )}
          <div
            className={`${styles.dropZone}${dropping
              ? ` ${styles.dropZoneActive}`
              : ''}`}
            onDragOver={(e) => {
              e.preventDefault()
              e.dataTransfer.dropEffect = 'copy'
              setDropping(true)
            }}
            onDragLeave={() => setDropping(false)}
            onDrop={(e) => {
              e.preventDefault()
              setDropping(false)
              const model = draggedModel(e.dataTransfer)
              if (model) {
                setError(undefined)
                addModel(model)
              }
              else {
                setError('Only loaded models can be added: drag a model from the assets, or import it first')
              }
            }}
          >
            Drag models here from the assets
          </div>
          <select className={styles.select} value="" onChange={e => e.target.value && addModel(e.target.value)}>
            <option value="">+ Add model…</option>
            {modelNames().map(name => <option key={name} value={name}>{name}</option>)}
          </select>
        </>
      )}
      {!groups.length && naming === undefined && <p className={styles.hint}>Make a group (New), drag models into it, then paint it with the Paint brush.</p>}
    </Section>
  )
}

/* ── panel ─────────────────────────────────────────── */

export default function BrushesPanel() {
  const tool = useBrushTool()
  const brushes = useBrushes()
  const groups = [
    ...new Set(brushes.map(b => b.group)),
  ]
  const [group, setGroup] = useState(() => tool?.definition?.group ?? groups[0] ?? 'Sculpt')

  // Follow the brush in use, also when it was picked elsewhere (a shortcut, a plugin)
  const activeGroup = tool?.definition?.group
  useEffect(() => {
    if (activeGroup)
      setGroup(activeGroup)
  }, [activeGroup])

  if (!tool)
    return <p className={styles.hint}>The editor is starting…</p>

  const definition = tool.definition
  const inGroup = brushes.filter(b => b.group === group)
  const needsTerrain = inGroup.some(b => b.target === 'terrain') || inGroup.some(b => b.uses?.layers)
  const terrain = tool.terrain()
  const s = tool.settings
  const pick = (brush: BrushDefinition & { key: string }) => tool.setBrush(tool.brush === brush.key
    ? null
    : brush.key)

  return (
    <div className={styles.panel}>
      <div className={styles.tabs} role="group" aria-label="Brush groups">
        {groups.map(g => (
          <button
            key={g}
            aria-pressed={g === group}
            className={`${styles.tab}${g === group
              ? ` ${styles.tabActive}`
              : ''}`}
            onClick={() => setGroup(g)}
          >
            {g}
          </button>
        ))}
      </div>

      <div className={styles.brushes}>
        {inGroup.map(brush => (
          <button
            key={brush.key}
            title={`${brush.description ?? brush.label ?? brush.name}${brush.plugin
              ? ` (${brush.plugin})`
              : ''}`}
            aria-pressed={tool.brush === brush.key}
            className={`${styles.brush}${tool.brush === brush.key
              ? ` ${styles.brushActive}`
              : ''}`}
            onClick={() => pick(brush)}
          >
            <Icon paths={brush.icon} />
            <span>{brush.label ?? brush.name}</span>
          </button>
        ))}
      </div>
      <p className={styles.hint}>
        {definition
          ? 'Drag to paint · Shift: opposite · [ ] size · Ctrl+Z undo · Esc stop'
          : 'Pick a brush to paint. Select objects again with Esc or by clicking the brush once more.'}
      </p>

      {needsTerrain && !terrain && (
        <Section title="Terrain" card>
          <p className={styles.hint}>These brushes work on a terrain. The scene has none yet.</p>
          <button className={styles.button} onClick={() => tool.createTerrain()}>Create terrain</button>
        </Section>
      )}

      <Section
        title="Brush"
        actions={(
          <span className={styles.actions}>
            <button className={styles.small} disabled={!tool.canUndo} onClick={() => tool.undo()} title="Undo stroke (Ctrl+Z)">Undo</button>
            <button className={styles.small} disabled={!tool.canRedo} onClick={() => tool.redo()} title="Redo stroke (Ctrl+Shift+Z)">Redo</button>
          </span>
        )}
      >
        <Slider label="size (m)" value={s.radius} min={0.1} max={100} step={0.1} onChange={v => tool.setSettings({ radius: v })} />
        <Slider label="strength" value={s.strength} min={0} max={1} step={0.01} onChange={v => tool.setSettings({ strength: v })} />
        <Slider label="falloff" value={s.falloff} min={0} max={1} step={0.01} onChange={v => tool.setSettings({ falloff: v })} />
        <Slider label="spacing" value={s.spacing} min={0.05} max={2} step={0.05} onChange={v => tool.setSettings({ spacing: v })} />
        {definition?.options?.map(option => (
          <OptionField
            key={option.key}
            option={option}
            value={tool.options(tool.brush!)[option.key]}
            onChange={v => tool.setOption(tool.brush!, option.key, v)}
          />
        ))}
      </Section>

      {terrain && (definition?.uses?.layers || (!definition && group === 'Paint')) && <TerrainLayers tool={tool} terrain={terrain} />}
      {(definition
        ? definition.group === 'Vegetation'
        : group === 'Vegetation') && <VegetationGroups tool={tool} />}
      {(definition?.uses?.scatterBrush || (!definition && group === 'Scatter')) && (
        <>
          <ScatterBrushes tool={tool} />
          <ScatterLayerGroups tool={tool} />
        </>
      )}
    </div>
  )
}
