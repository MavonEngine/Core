import type { EditorHelperAttachment, PropertyField } from '@mavonengine/core/Editor/EditorHelper'
import type { SceneEntry } from '@mavonengine/core/Scene/GameScene'
import type { ContainerApi } from '@tweakpane/core'
import type { Material, Object3D } from 'three'
import EditorHelper, { attachmentProperties } from '@mavonengine/core/Editor/EditorHelper'
import { getSceneObject } from '@mavonengine/core/Scene/SceneObjectRegistry'
import { isMesh } from '@mavonengine/core/Utils/three'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Pane } from 'tweakpane'
import ParticleViewer from './Assets/ParticleViewer'
import Icon from './Icon'
import { objectIcon } from './objectIcon'
import styles from './PropertiesPanel.module.css'
import { selectable } from './sceneSelection'
import SectionLabel from './SectionLabel'

interface PrefabPaneConfig {
  label: string
  addBindings(folder: ContainerApi): void
}

/* ── drag-to-adjust input (like Tweakpane scrubbing) ── */

function DraggableInput({ value, onChange, speed, className }: { value: number, onChange(v: number): void, speed?: number, className?: string }) {
  const inputRef = useRef<HTMLInputElement>(null)
  const dragState = useRef<{ startX: number, startVal: number, dragged: boolean } | null>(null)
  const fmt = (n: number) => Number.parseFloat(n.toFixed(2)).toString()
  const s = speed ?? 0.01

  const onPointerDown = (e: React.PointerEvent<HTMLInputElement>) => {
    if (document.activeElement === inputRef.current)
      return
    e.preventDefault()
    dragState.current = { startX: e.clientX, startVal: value, dragged: false }

    const onMove = (ev: PointerEvent) => {
      if (!dragState.current)
        return
      const dx = ev.clientX - dragState.current.startX
      if (Math.abs(dx) > 2)
        dragState.current.dragged = true
      if (dragState.current.dragged) {
        const newVal = dragState.current.startVal + dx * s
        onChange(Number.parseFloat(newVal.toFixed(4)))
      }
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      if (!dragState.current?.dragged) {
        inputRef.current?.focus()
        inputRef.current?.select()
      }
      dragState.current = null
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const commit = (raw: string) => {
    const v = Number.parseFloat(raw)
    if (!Number.isNaN(v))
      onChange(v)
  }

  return (
    <input
      ref={inputRef}
      className={className}
      defaultValue={fmt(value)}
      key={fmt(value)}
      onPointerDown={onPointerDown}
      onBlur={e => commit(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter') {
          commit((e.target as HTMLInputElement).value);
          (e.target as HTMLInputElement).blur()
        }
      }}
      onKeyUp={e => e.stopPropagation()}
    />
  )
}

/* ── tiny reusable pieces ─────────────────────────── */

function SectionHeader({ index, title, expanded, onToggle }: { index: number, title: string, expanded: boolean, onToggle(): void }) {
  return (
    <button className={styles.sectionHeader} aria-expanded={expanded} onClick={onToggle}>
      <SectionLabel index={index} title={title} />
      <Icon
        name={expanded
          ? 'chevronDown'
          : 'chevronRight'}
        size={12}
        strokeWidth={2}
      />
    </button>
  )
}

const AXES = ['x', 'y', 'z'] as const

function Vec3Row({ label, x, y, z, onChange }: { label: string, x: number, y: number, z: number, onChange(axis: 'x' | 'y' | 'z', v: number): void }) {
  const values = { x, y, z }
  return (
    <>
      <span className={styles.propertyLabel}>{label}</span>
      {AXES.map(axis => (
        <label key={axis} className={styles.axisField} aria-label={`${label} ${axis.toUpperCase()}`}>
          <span className={`${styles.axisLetter} ${styles[`axis${axis.toUpperCase()}`]}`}>{axis.toUpperCase()}</span>
          <DraggableInput className={styles.draggableInput} value={values[axis]} onChange={v => onChange(axis, v)} />
        </label>
      ))}
    </>
  )
}

function CheckboxRow({ label, checked, onChange }: { label: string, checked: boolean, onChange(v: boolean): void }) {
  const id = `cb-${label}`
  return (
    <div className={styles.checkboxRow}>
      <input id={id} type="checkbox" className={styles.checkbox} checked={checked} onChange={e => onChange(e.target.checked)} />
      <label htmlFor={id} className={styles.checkboxLabel}>{label}</label>
    </div>
  )
}

function ColorRow({ label, value, onChange }: { label: string, value: string, onChange(v: string): void }) {
  return (
    <div className={styles.propertyRow}>
      <span className={styles.propertyLabelWide}>{label}</span>
      <input
        type="color"
        className={styles.colorInput}
        defaultValue={value}
        key={value}
        onChange={e => onChange(e.target.value)}
      />
    </div>
  )
}

function ReadonlyRow({ label, value }: { label: string, value: string }) {
  return (
    <div className={styles.propertyRow}>
      <span className={styles.propertyLabelWide}>{label}</span>
      <span className={styles.valueDisplay}>{value}</span>
    </div>
  )
}

/** A number with no fixed range: drag sideways or type it */
function NumberRow({ label, value, min, max, step, onChange }: { label: string, value: number, min?: number, max?: number, step?: number, onChange(v: number): void }) {
  const clamp = (v: number) => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v))
  return (
    <div className={styles.propertyRow}>
      <span className={styles.propertyLabelWide}>{label}</span>
      <label className={`${styles.axisField} ${styles.numberField}`} aria-label={label}>
        <DraggableInput className={styles.draggableInput} value={value} speed={step} onChange={v => onChange(clamp(v))} />
      </label>
    </div>
  )
}

function SelectRow({ label, value, options, onChange, refresh }: {
  label: string
  value: string
  options: { value: string, label: string }[]
  onChange(v: string): void
  refresh?(): Promise<unknown>
}) {
  // Re-render once the options are refreshed
  const [, setVersion] = useState(0)
  useEffect(() => {
    let live = true
    refresh?.().then(() => live && setVersion(v => v + 1), () => {})
    return () => {
      live = false
    }
  }, [refresh])

  // The current value stays choosable even when the list doesn't have it (not loaded yet, or removed)
  const all = options.some(option => option.value === value)
    ? options
    : [
        ...options,
        { value, label: value },
      ]
  return (
    <div className={styles.propertyRow}>
      <span className={styles.propertyLabelWide}>{label}</span>
      <select className={styles.select} value={value} onChange={e => onChange(e.target.value)}>
        {all.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </div>
  )
}

function SliderRow({ label, value, min, max, step, onChange }: { label: string, value: number, min: number, max: number, step?: number, onChange(v: number): void }) {
  const trackRef = useRef<HTMLDivElement>(null)
  const s = step ?? 1

  const clamp = (v: number) => Math.round(Math.min(max, Math.max(min, v)) / s) * s
  const pct = ((clamp(value) - min) / (max - min)) * 100

  const valueFromMouse = (clientX: number) => {
    const rect = trackRef.current!.getBoundingClientRect()
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
    return clamp(min + ratio * (max - min))
  }

  const onPointerDown = (e: React.PointerEvent) => {
    e.preventDefault()
    const newVal = valueFromMouse(e.clientX)
    onChange(newVal)

    const onMove = (ev: PointerEvent) => onChange(valueFromMouse(ev.clientX))
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const handleInput = (raw: string) => {
    const v = Number.parseFloat(raw)
    if (!Number.isNaN(v))
      onChange(clamp(v))
  }

  return (
    <div className={styles.sliderRow}>
      <span className={styles.propertyLabelWide}>{label}</span>
      <div className={styles.sliderTrack} ref={trackRef} onPointerDown={onPointerDown}>
        <div className={styles.sliderFill} style={{ width: `${pct}%` }} />
        <div className={styles.sliderThumb} style={{ left: `${pct}%` }} />
      </div>
      <input
        className={styles.sliderInput}
        defaultValue={String(clamp(value))}
        key={`${label}-${clamp(value)}`}
        onBlur={e => handleInput(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter')
            handleInput((e.target as HTMLInputElement).value)
        }}
        onKeyUp={e => e.stopPropagation()}
      />
    </div>
  )
}

/* ── Prefab pane (still uses tweakpane for addon-contributed UI) ── */

function PrefabPane({ config }: { config: PrefabPaneConfig }) {
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!containerRef.current)
      return
    const pane = new Pane({ container: containerRef.current, title: config.label })
    config.addBindings(pane)
    return () => pane.dispose()
  }, [config])

  return <div className={styles.prefabSection} ref={containerRef} />
}

/**
 * The fields the Properties panel shows for `object`: its editor helper's, or those of the scene object it is the
 * instance of (e.g. a Model's Auto LOD)
 */
function propertiesOf(object: Object3D): PropertyField[] | null {
  const helper = EditorHelper.from(object)?.attachment
  if (helper)
    return attachmentProperties(helper)
  const sceneObject = window.Game.activeScene?.entryOfObject3D(object)?.object as EditorHelperAttachment | undefined
  return attachmentProperties(sceneObject && 'properties' in sceneObject
    ? sceneObject
    : undefined)
}

/* ── Selected object header ──────────────────────── */

/** What the editor knows of where the selection comes from: its scene entry, or the live entity it belongs to */
function describe(object: Object3D) {
  const scene = window.Game.activeScene
  const entry = scene?.entryOfObject3D(object)
  const liveId = entry
    ? undefined
    : [...window.Game.world.entities.items].find(([, entity]) => selectable(entity) === object)?.[0]
  // A live entity standing in for a scene object only the server builds: what the server sends of it
  const serverEntry = liveId === undefined
    ? undefined
    : scene?.getEntries().find((other: SceneEntry) => other.data.id === liveId && !other.object)
  return {
    id: entry?.data.id ?? liveId,
    type: entry
      ? getSceneObject(entry.data.type)?.label ?? entry.data.type
      : object.type,
    sceneType: entry?.data.type ?? serverEntry?.data.type,
    live: liveId !== undefined,
    server: !!serverEntry || (!!entry && !entry.object),
  }
}

function ObjectHeader({ object, onToggleVisible }: { object: Object3D, onToggleVisible(): void }) {
  const info = describe(object)
  const { icon } = objectIcon(info.sceneType ?? object.type)
  const name = object.name || info.id || object.type

  return (
    <div className={styles.header}>
      <div className={styles.headerRow}>
        <span className={styles.headerIcon}>
          <Icon name={icon} size={18} color="var(--accent-text)" />
        </span>
        <div className={styles.headerText}>
          <span className={styles.headerName}>{name}</span>
          <span className={styles.headerMeta}>
            {`${info.type} · ${info.id ?? object.uuid.slice(0, 8)}`}
          </span>
        </div>
        <button
          className={styles.iconButton}
          aria-label={object.visible
            ? 'Hide object'
            : 'Show object'}
          aria-pressed={!object.visible}
          title={object.visible
            ? 'Hide'
            : 'Show'}
          onClick={onToggleVisible}
        >
          <Icon
            name={object.visible
              ? 'eye'
              : 'eyeOff'}
            size={14}
            strokeWidth={2}
          />
        </button>
      </div>
      <div className={styles.badges}>
        {info.server && <span className={`${styles.pill} ${styles.pillServer}`}>● SERVER</span>}
        {info.live && <span className={`${styles.pill} ${styles.pillLive}`}>● LIVE</span>}
        <span className={styles.pill}>{object.type.toUpperCase()}</span>
      </div>
    </div>
  )
}

/* ── Main panel ───────────────────────────────────── */

export default function PropertiesPanel() {
  const [object, setObject] = useState<Object3D | null>(null)
  const [, forceUpdate] = useState(0)
  const [prefabPanes, setPrefabPanes] = useState<Map<string, PrefabPaneConfig>>(new Map())

  const tick = useCallback(() => forceUpdate(n => n + 1), [])

  /* section collapse state */
  const [expandTransform, setExpandTransform] = useState(true)
  const [expandInfo, setExpandInfo] = useState(true)
  const [expandMaterial, setExpandMaterial] = useState(true)
  const [expandLight, setExpandLight] = useState(true)

  /* listen for selection */
  useEffect(() => {
    function onObjectSelected(selected: Object3D) {
      setObject(prev => prev?.uuid !== selected.uuid
        ? selected
        : prev)
    }
    function onObjectDeselected() {
      setObject(null)
    }
    window.Game.editor?.on('objectSelected', onObjectSelected)
    window.Game.editor?.on('objectDeselected', onObjectDeselected)
    return () => {
      window.Game.editor?.off('objectSelected', onObjectSelected)
      window.Game.editor?.off('objectDeselected', onObjectDeselected)
    }
  }, [])

  /* listen for prefab panes */
  useEffect(() => {
    function onPrefabCreated(config: PrefabPaneConfig) {
      setPrefabPanes(prev => prev.has(config.label)
        ? prev
        : new Map(prev).set(config.label, config))
    }
    function onPrefabPanesCleared() {
      setPrefabPanes(new Map())
    }
    window.Game.editor?.on('prefabCreated', onPrefabCreated)
    window.Game.editor?.on('prefabPanesCleared', onPrefabPanesCleared)
    return () => {
      window.Game.editor?.off('prefabCreated', onPrefabCreated)
      window.Game.editor?.off('prefabPanesCleared', onPrefabPanesCleared)
    }
  }, [])

  /* poll for live updates (e.g. dragging gizmos) — only re-render when the transform or the helper's fields changed */
  const prevTransformRef = useRef('')
  useEffect(() => {
    if (!object)
      return
    prevTransformRef.current = ''
    const id = setInterval(() => {
      // The helper's fields can change on their own, e.g. a material graph's parameters once it has loaded
      const fields = propertiesOf(object)?.map(field => field.type === 'info'
        ? `${field.label}=${field.getValue()}`
        : field.label).join() ?? ''
      const key = `${object.position.x},${object.position.y},${object.position.z},${object.rotation.x},${object.rotation.y},${object.rotation.z},${object.scale.x},${object.scale.y},${object.scale.z}|${fields}`
      if (key !== prevTransformRef.current) {
        prevTransformRef.current = key
        tick()
      }
    }, 200)
    return () => clearInterval(id)
  }, [object, tick])

  if (!object) {
    return <div className={styles.empty}>Select an object</div>
  }

  const meshObject = isMesh(object)
  const materials: Material[] = meshObject
    ? (Array.isArray(object.material)
        ? object.material
        : [object.material])
    : []
  const helperProperties = propertiesOf(object)
  let section = 0

  return (
    <div className={styles.container}>
      <ObjectHeader
        object={object}
        onToggleVisible={() => {
          object.visible = !object.visible
          tick()
        }}
      />

      {/* Transform */}
      <section className={styles.section}>
        <SectionHeader index={++section} title="Transform" expanded={expandTransform} onToggle={() => setExpandTransform(v => !v)} />
        {expandTransform && (
          <div className={styles.transformGrid}>
            <Vec3Row
              label="Position"
              x={object.position.x}
              y={object.position.y}
              z={object.position.z}
              onChange={(axis, v) => {
                object.position[axis] = v
                tick()
              }}
            />
            <Vec3Row
              label="Rotation"
              x={object.rotation.x}
              y={object.rotation.y}
              z={object.rotation.z}
              onChange={(axis, v) => {
                object.rotation[axis] = v
                tick()
              }}
            />
            <Vec3Row
              label="Scale"
              x={object.scale.x}
              y={object.scale.y}
              z={object.scale.z}
              onChange={(axis, v) => {
                object.scale[axis] = v
                tick()
              }}
            />
          </div>
        )}
      </section>

      {/* Info */}
      <section className={styles.section}>
        <SectionHeader index={++section} title="Info" expanded={expandInfo} onToggle={() => setExpandInfo(v => !v)} />
        {expandInfo && (
          <div className={styles.rows}>
            <CheckboxRow
              label="visible"
              checked={object.visible}
              onChange={(v) => {
                object.visible = v
                tick()
              }}
            />
            <CheckboxRow
              label="castShadow"
              checked={object.castShadow}
              onChange={(v) => {
                object.castShadow = v
                tick()
              }}
            />
            <CheckboxRow
              label="receiveShadow"
              checked={object.receiveShadow}
              onChange={(v) => {
                object.receiveShadow = v
                tick()
              }}
            />
            <ReadonlyRow label="uuid" value={object.uuid} />
          </div>
        )}
      </section>

      {/* Material (mesh only) */}
      {meshObject && (
        <section className={styles.section}>
          <SectionHeader index={++section} title="Material" expanded={expandMaterial} onToggle={() => setExpandMaterial(v => !v)} />
          {expandMaterial && (
            <div className={styles.rows}>
              <CheckboxRow
                label="wireframe"
                checked={(materials[0] as { wireframe?: boolean }).wireframe ?? false}
                onChange={(v) => {
                  materials.forEach((m) => {
                    (m as { wireframe?: boolean, needsUpdate: boolean }).wireframe = v
                    m.needsUpdate = true
                  })
                  tick()
                }}
              />
            </div>
          )}
        </section>
      )}

      {/* Helper properties (e.g. lights, primitive material and geometry) */}
      {helperProperties && (
        <section className={styles.section}>
          <SectionHeader index={++section} title="Properties" expanded={expandLight} onToggle={() => setExpandLight(v => !v)} />
          {expandLight && (
            <div className={styles.rows}>
              {helperProperties.map((field) => {
                if (field.type === 'color') {
                  return (
                    <ColorRow
                      key={field.label}
                      label={field.label}
                      value={field.getValue()}
                      onChange={(v) => {
                        field.setValue(v)
                        tick()
                      }}
                    />
                  )
                }
                if (field.type === 'slider') {
                  return (
                    <SliderRow
                      key={field.label}
                      label={field.label}
                      min={field.min}
                      max={field.max}
                      step={field.step}
                      value={field.getValue()}
                      onChange={(v) => {
                        field.setValue(v)
                        tick()
                      }}
                    />
                  )
                }
                if (field.type === 'number') {
                  return (
                    <NumberRow
                      key={field.label}
                      label={field.label}
                      min={field.min}
                      max={field.max}
                      step={field.step}
                      value={field.getValue()}
                      onChange={(v) => {
                        field.setValue(v)
                        tick()
                      }}
                    />
                  )
                }
                if (field.type === 'select') {
                  return (
                    <SelectRow
                      key={field.label}
                      label={field.label}
                      value={field.getValue()}
                      options={field.options()}
                      refresh={field.refresh}
                      onChange={(v) => {
                        field.setValue(v)
                        tick()
                      }}
                    />
                  )
                }
                if (field.type === 'buttons') {
                  return (
                    <div key={field.label} className={styles.propertyRow}>
                      <span className={styles.propertyLabelWide}>{field.label}</span>
                      <div className={styles.buttonGroup}>
                        {field.buttons.map(button => (
                          <button key={button.label} type="button" className={styles.actionButton} onClick={() => button.onClick()}>
                            {button.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )
                }
                if (field.type === 'particlePreview') {
                  const name = field.getValue()
                  return name
                    ? (
                        <div key={field.label} className={styles.previewBox} title={`${name}, by itself`}>
                          <ParticleViewer particleName={name} />
                        </div>
                      )
                    : null
                }
                if (field.type === 'info')
                  return <ReadonlyRow key={field.label} label={field.label} value={field.getValue()} />
                if (field.type === 'checkbox') {
                  return (
                    <CheckboxRow
                      key={field.label}
                      label={field.label}
                      checked={field.getValue()}
                      onChange={(v) => {
                        field.setValue(v)
                        tick()
                      }}
                    />
                  )
                }
                return null
              })}
            </div>
          )}
        </section>
      )}

      {/* Prefab panes (still use tweakpane for addon-contributed UI) */}
      {Array.from(prefabPanes.values(), config => <PrefabPane key={config.label} config={config} />)}
    </div>
  )
}
