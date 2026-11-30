import type GameScene from '@mavonengine/core/Scene/GameScene'
import type { SceneEntry } from '@mavonengine/core/Scene/GameScene'
import type { SceneEnvironment } from '@mavonengine/core/Scene/types'
import type GameObject from '@mavonengine/core/World/GameObject'
import { getSceneObject } from '@mavonengine/core/Scene/SceneObjectRegistry'
import { useEffect, useReducer, useState } from 'react'
import { Object3D } from 'three'
import Icon from './Icon'
import { objectIcon } from './objectIcon'
import styles from './ScenePanel.module.css'
import SectionLabel from './SectionLabel'

/** The Object3D the editor selects for a game object: its instance, or its editor helper's gizmo */
function selectable(object: GameObject | undefined): Object3D | undefined {
  if (!object)
    return undefined
  const { instance, editorHelper } = object as { instance?: unknown, editorHelper?: { mesh: Object3D } }
  if (instance instanceof Object3D)
    return instance
  return editorHelper?.mesh
}

function typeLabel(type: string) {
  return getSceneObject(type)?.label ?? type
}

/** Re-render on scene and editor events, and twice a second for what the server sends */
function useSceneRefresh(): GameScene | undefined {
  const [, refresh] = useReducer((n: number) => n + 1, 0)

  useEffect(() => {
    const editor = window.Game.editor
    const events = [
      'sceneChanged',
      'sceneSaved',
      'sceneSaving',
      'sceneSaveFailed',
      'objectSelected',
      'objectDeselected',
      'assetDropped',
    ]
    events.forEach(event => editor?.on(event, refresh))
    const timer = setInterval(refresh, 500)
    return () => {
      events.forEach(event => editor?.off(event, refresh))
      clearInterval(timer)
    }
  }, [])

  return window.Game.activeScene
}

/** The scene's entries in outliner order: an entry whose `target` prop names another one (a logic graph) right after it */
function outlinerOrder(entries: SceneEntry[]): { entry: SceneEntry, child: boolean }[] {
  const ids = new Set(entries.map(entry => entry.data.id))
  const parentOf = (entry: SceneEntry) => {
    const target = entry.data.props?.target
    return typeof target === 'string' && target !== entry.data.id && ids.has(target)
      ? target
      : undefined
  }
  const ordered: { entry: SceneEntry, child: boolean }[] = []
  for (const entry of entries) {
    if (parentOf(entry))
      continue
    ordered.push({ entry, child: false })
    for (const child of entries.filter(other => parentOf(other) === entry.data.id))
      ordered.push({ entry: child, child: true })
  }
  return ordered
}

export default function ScenePanel() {
  const scene = useSceneRefresh()
  const [saveError, setSaveError] = useState<string>()
  const [expanded, setExpanded] = useState<string | null>(null)
  const [filter, setFilter] = useState('')

  useEffect(() => {
    const editor = window.Game.editor
    const clear = () => setSaveError(undefined)
    const failed = ({ error }: { error: string }) => setSaveError(error)
    editor?.on('sceneSaving', clear)
    editor?.on('sceneSaved', clear)
    editor?.on('sceneSaveFailed', failed)
    return () => {
      editor?.off('sceneSaving', clear)
      editor?.off('sceneSaved', clear)
      editor?.off('sceneSaveFailed', failed)
    }
  }, [])

  if (!scene)
    return <div className={styles.empty}>No scene loaded</div>

  const entries = scene.getEntries().filter(entry => !entry.object?.garbageCollect)
  const sceneObjects = new Set(entries.map(entry => entry.object).filter(Boolean))
  const live = [...window.Game.world.entities.items].filter(([, object]) => !sceneObjects.has(object) && !object.garbageCollect)
  const activeItem = window.Game.editor && 'activeItem' in window.Game.editor
    ? window.Game.editor.activeItem as Object3D | null
    : null
  const selectedId = scene.entryOfObject3D(activeItem)?.data.id

  const query = filter.trim().toLowerCase()
  const matches = (...texts: string[]) => !query || texts.some(text => text.toLowerCase().includes(query))
  const rows = outlinerOrder(entries).filter(({ entry }) => matches(entry.data.name ?? '', entry.data.id, typeLabel(entry.data.type)))
  const liveRows = live.map(([id, object]) => ({
    id,
    object,
    typeName: (object as { $typeName?: string }).$typeName ?? object.constructor.name,
  })).filter(row => matches(row.id, row.typeName))

  return (
    <div className={styles.container}>
      <div className={styles.filterWrap}>
        <label className={styles.filter}>
          <Icon name="search" size={13} strokeWidth={2} />
          <input
            placeholder="Filter objects"
            aria-label="Filter objects"
            value={filter}
            onChange={e => setFilter(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Escape')
                setFilter('')
            }}
            onKeyUp={e => e.stopPropagation()}
          />
        </label>
      </div>
      {saveError && <div className={styles.error} role="alert">{saveError}</div>}

      <div className={styles.sectionRow}>
        <SectionLabel index={1} title={`Objects · ${entries.length}`} />
      </div>
      <ul className={styles.list}>
        {rows.map(({ entry, child }) => (
          <SceneRow
            key={entry.data.id}
            scene={scene}
            entry={entry}
            child={child}
            selected={entry.data.id === selectedId}
            expanded={expanded === entry.data.id}
            onToggle={() => setExpanded(expanded === entry.data.id
              ? null
              : entry.data.id)}
          />
        ))}
        {query && rows.length === 0 && <li className={styles.hint}>No objects match</li>}
      </ul>

      <div className={styles.sectionRow} title="Not part of the scene file: players and what the server spawns. Never saved.">
        <SectionLabel index={2} title={`Live · not saved · ${live.length}`} />
      </div>
      <ul className={styles.list}>
        {live.length === 0 && <li className={styles.hint}>Nothing from the game or server</li>}
        {liveRows.map(({ id, object, typeName }) => {
          const target = selectable(object)
          const selected = !!target && target === activeItem
          return (
            <li key={id}>
              <button
                className={`${styles.row} ${selected
                  ? styles.selected
                  : ''}`}
                aria-current={selected || undefined}
                onClick={() => target && window.Game.editor?.selectObject(target)}
                title={target
                  ? 'Select'
                  : 'Has no object to select'}
              >
                <span className={styles.liveDot} aria-hidden="true">●</span>
                <span className={`${styles.name} ${styles.mono}`}>{id}</span>
                <span className={styles.type}>{typeName}</span>
              </button>
            </li>
          )
        })}
      </ul>

      <div className={styles.spacer} />
      <SceneSettings scene={scene} />
    </div>
  )
}

function SceneRow({ scene, entry, child, selected, expanded, onToggle }: { scene: GameScene, entry: SceneEntry, child: boolean, selected: boolean, expanded: boolean, onToggle(): void }) {
  const target = selectable(entry.object)
  const builtHere = !!entry.object
  const { icon, color } = objectIcon(entry.data.type)
  const name = entry.data.name ?? entry.data.id

  return (
    <li>
      <div className={`${styles.rowWrap} ${child
        ? styles.child
        : ''}`}
      >
        <button
          className={styles.expand}
          aria-label={expanded
            ? `Hide details of ${name}`
            : `Show details of ${name}`}
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <Icon
            name={expanded
              ? 'chevronDown'
              : 'chevronRight'}
            size={10}
            strokeWidth={2.5}
          />
        </button>
        <button
          className={`${styles.row} ${selected
            ? styles.selected
            : ''}`}
          aria-current={selected || undefined}
          title={typeLabel(entry.data.type)}
          onClick={() => (target
            ? window.Game.editor?.selectObject(target)
            : onToggle())}
        >
          <Icon name={icon} size={14} color={color} />
          <span className={styles.name}>{name}</span>
          {builtHere
            ? <span className={styles.type}>{typeLabel(entry.data.type)}</span>
            : (
                <span className={styles.badge} title="Not built in the client: only the server builds it, e.g. from what it sends. Its props can be edited here.">
                  SERVER
                </span>
              )}
        </button>
      </div>
      {expanded && <EntryDetails scene={scene} entry={entry} />}
    </li>
  )
}

/** The id, name, and the props of objects that aren't built here (others are edited in Properties) */
function EntryDetails({ scene, entry }: { scene: GameScene, entry: SceneEntry }) {
  const props = entry.data.props ?? {}
  const [x, y, z] = entry.data.transform.position

  return (
    <div className={styles.details}>
      <label className={styles.field}>
        <span>id</span>
        <code>{entry.data.id}</code>
      </label>
      <label className={styles.field}>
        <span>name</span>
        <input
          defaultValue={entry.data.name ?? ''}
          placeholder={entry.data.id}
          onKeyDown={e => e.stopPropagation()}
          onBlur={e => scene.setName(entry.data.id, e.target.value.trim())}
        />
      </label>
      <label className={styles.field}>
        <span>type</span>
        <code>{entry.data.type}</code>
      </label>
      {!entry.object && (
        <>
          <label className={styles.field}>
            <span>position</span>
            <code>{[x, y, z].map(n => Number(n.toFixed(2))).join(', ')}</code>
          </label>
          {Object.entries(props).map(([key, value]) => (
            <PropField key={key} name={key} value={value} onChange={v => scene.setProps(entry.data.id, { [key]: v })} />
          ))}
          {Object.keys(props).length === 0 && <div className={styles.hint}>No props</div>}
        </>
      )}
      <button className={styles.removeButton} onClick={() => scene.remove(entry.data.id)}>Remove from scene</button>
    </div>
  )
}

function PropField({ name, value, onChange }: { name: string, value: unknown, onChange(value: unknown): void }) {
  const stop = (e: React.KeyboardEvent) => e.stopPropagation()

  let input
  if (typeof value === 'boolean') {
    input = <input type="checkbox" checked={value} onChange={e => onChange(e.target.checked)} />
  }
  else if (typeof value === 'number') {
    input = (
      <input
        type="number"
        defaultValue={value}
        key={value}
        step="any"
        onKeyDown={stop}
        onBlur={(e) => {
          const n = Number.parseFloat(e.target.value)
          if (!Number.isNaN(n) && n !== value)
            onChange(n)
        }}
      />
    )
  }
  else if (typeof value === 'string') {
    input = <input defaultValue={value} key={value} onKeyDown={stop} onBlur={e => e.target.value !== value && onChange(e.target.value)} />
  }
  else {
    input = <code title="Edit this in the scene file">{JSON.stringify(value)}</code>
  }

  return (
    <label className={styles.field}>
      <span>{name}</span>
      {input}
    </label>
  )
}

/** The HDR maps the game has loaded, by name: what the environment can be */
function hdrResources(): string[] {
  return (window.Game.resources.sources ?? []).filter(source => source.type === 'hdrTexture').map(source => source.name)
}

function SceneSettings({ scene }: { scene: GameScene }) {
  const [open, setOpen] = useState(false)
  const { background, fog, environment } = scene.settings
  const stop = (e: React.KeyboardEvent) => e.stopPropagation()
  const maps = hdrResources()
  const setEnvironment = (changes: Partial<SceneEnvironment>) => scene.setSettings({
    environment: {
      ...environment!,
      ...changes,
    },
  })

  return (
    <section className={styles.settings} aria-label="Scene settings">
      <button className={styles.settingsHeader} aria-expanded={open} onClick={() => setOpen(!open)}>
        <SectionLabel index={3} title="Settings" />
        <Icon
          name={open
            ? 'chevronDown'
            : 'chevronRight'}
          size={12}
          strokeWidth={2}
        />
      </button>
      {!open && (
        <>
          <SummaryRow label="Background" value={background ?? 'none'} />
          <SummaryRow
            label="Fog"
            value={fog
              ? `density ${fog.density}`
              : 'off'}
          />
          <SummaryRow label="Environment" value={environment?.resource ?? 'none'} />
        </>
      )}
      {open && (
        <div className={styles.settingsFields}>
          <label className={styles.field}>
            <span>background</span>
            <input
              type="checkbox"
              checked={!!background}
              onChange={e => scene.setSettings({
                background: e.target.checked ? '#87ceeb' : undefined,
              })}
            />
            {background && <input type="color" value={background} onChange={e => scene.setSettings({ background: e.target.value })} />}
          </label>
          <label className={styles.field}>
            <span>fog</span>
            <input
              type="checkbox"
              checked={!!fog}
              onChange={e => scene.setSettings({
                fog: e.target.checked
                  ? { color: background ?? '#ffffff', density: 0.01 }
                  : undefined,
              })}
            />
            {fog && (
              <input
                type="color"
                value={fog.color}
                onChange={e => scene.setSettings({
                  fog: { ...fog, color: e.target.value },
                })}
              />
            )}
          </label>
          {fog && (
            <label className={styles.field}>
              <span>fog density</span>
              <input
                type="number"
                step="0.001"
                min="0"
                defaultValue={fog.density}
                onKeyDown={stop}
                onBlur={e => scene.setSettings({
                  fog: { ...fog, density: Number.parseFloat(e.target.value) || 0 },
                })}
              />
            </label>
          )}
          <label className={styles.field} title="An HDR map lighting the scene. Import HDRIs with the Poly Haven or ambientCG plugin, or add an hdrTexture resource">
            <span>environment</span>
            <select
              value={environment?.resource ?? ''}
              onChange={e => scene.setSettings({
                environment: e.target.value
                  ? {
                      intensity: 1,
                      background: true,
                      ...environment,
                      resource: e.target.value,
                    }
                  : undefined,
              })}
            >
              <option value="">none</option>
              {environment && !maps.includes(environment.resource) && <option value={environment.resource}>{`${environment.resource} (not loaded)`}</option>}
              {maps.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          {environment && (
            <>
              <label className={styles.field}>
                <span>intensity</span>
                <input
                  type="range"
                  min="0"
                  max="3"
                  step="0.05"
                  value={environment.intensity ?? 1}
                  onChange={e => setEnvironment({
                    intensity: Number(e.target.value),
                  })}
                />
              </label>
              <label className={styles.field}>
                <span>rotation</span>
                <input
                  type="range"
                  min="0"
                  max="360"
                  step="1"
                  value={environment.rotation ?? 0}
                  onChange={e => setEnvironment({
                    rotation: Number(e.target.value),
                  })}
                />
              </label>
              <label className={styles.field} title="Tip the map around the horizontal axis: the horizon tilts. Rotation then spins the tilted map">
                <span>tilt</span>
                <input
                  type="range"
                  min="-180"
                  max="180"
                  step="1"
                  value={environment.tilt ?? 0}
                  onChange={e => setEnvironment({
                    tilt: Number(e.target.value),
                  })}
                />
              </label>
              <label className={styles.field} title="Let the world's sun light shine from the map's sun, with its color, so it casts shadows. An environment map casts none">
                <span>sun from map</span>
                <input
                  type="checkbox"
                  checked={!!environment.sun}
                  onChange={e => setEnvironment({ sun: e.target.checked })}
                />
              </label>
              {environment.sun && (
                <label className={styles.field} title="1 is as bright as the sun in the map">
                  <span>sun strength</span>
                  <input
                    type="range"
                    min="0"
                    max="3"
                    step="0.05"
                    value={environment.sunIntensity ?? 1}
                    onChange={e => setEnvironment({
                      sunIntensity: Number(e.target.value),
                    })}
                  />
                </label>
              )}
              <label className={styles.field} title="Show the map behind the scene, in place of the background color">
                <span>as background</span>
                <input
                  type="checkbox"
                  checked={!!environment.background}
                  onChange={e => setEnvironment({ background: e.target.checked })}
                />
              </label>
              {environment.background && (
                <label className={styles.field}>
                  <span>blur</span>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.01"
                    value={environment.blur ?? 0}
                    onChange={e => setEnvironment({
                      blur: Number(e.target.value),
                    })}
                  />
                </label>
              )}
            </>
          )}
        </div>
      )}
    </section>
  )
}

function SummaryRow({ label, value }: { label: string, value: string }) {
  return (
    <div className={styles.summaryRow}>
      <span>{label}</span>
      <span className={styles.summaryValue}>{value}</span>
    </div>
  )
}
