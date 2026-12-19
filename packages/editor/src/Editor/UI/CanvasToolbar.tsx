import type { EditorToggle } from '@mavonengine/core/Types/IEditor'
import type { TransformControlsMode } from 'three/examples/jsm/controls/TransformControls.js'
import type { ShadeMode } from '../../Editor'
import type { IconName } from './Icon'
import { useCallback, useEffect, useRef, useState } from 'react'
import styles from './CanvasPanel.module.css'
import Icon from './Icon'

const TOOLS: { mode: TransformControlsMode, label: string, icon: IconName }[] = [
  { mode: 'translate', label: 'Translate', icon: 'move' },
  { mode: 'rotate', label: 'Rotate', icon: 'rotate' },
  { mode: 'scale', label: 'Scale', icon: 'scale' },
]

export const SHADE_MODES: { mode: ShadeMode, label: string, paths: string[] }[] = [
  {
    mode: 'solid',
    label: 'Solid',
    paths: [
      'M12 3a9 9 0 1 0 0 18A9 9 0 0 0 12 3z',
      'M8 6.5C6.3 8.2 5.2 10 5.2 12s1.1 3.8 2.8 5.5',
    ],
  },
  {
    mode: 'flat',
    label: 'Flat',
    paths: [
      'M12 3L21 12L12 21L3 12Z',
    ],
  },
  {
    mode: 'wireframe',
    label: 'Wireframe',
    paths: [
      'M3 3h18v18H3z',
      'M9 3v18',
      'M15 3v18',
      'M3 9h18',
      'M3 15h18',
    ],
  },
  {
    mode: 'lod',
    label: 'LOD levels',
    paths: [
      'M12 3L3 20h18Z',
      'M7.5 11.5h9',
      'M12 11.5L9.75 16',
      'M12 11.5l2.25 4.5',
      'M5.25 16h13.5',
    ],
  },
]

/** Closes a popup on a pointer press outside it */
function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open)
      return
    function onPointerDown(e: PointerEvent) {
      if (ref.current && !ref.current.contains(e.target as Node))
        close()
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open, close])
  return ref
}

/** The game's overlay toggles (editor.addToggle), kept up as they're added and taken away, by section */
function useGameToggles(): [string, readonly EditorToggle[]][] {
  const [toggles, setToggles] = useState<readonly EditorToggle[]>(() => window.Game.editor?.toggles ?? [])
  useEffect(() => {
    const editor = window.Game.editor
    const refresh = () => setToggles(editor?.toggles ?? [])
    editor?.on('togglesChanged', refresh)
    return () => editor?.off('togglesChanged', refresh)
  }, [])
  const sections = new Map<string, EditorToggle[]>()
  for (const toggle of toggles) {
    sections.set(toggle.section ?? 'Game', [
      ...(sections.get(toggle.section ?? 'Game') ?? []),
      toggle,
    ])
  }
  return [...sections]
}

/** The viewport's floating controls: the transform tools and overlays top left, shading top right */
export default function CanvasToolbar() {
  const [activeMode, setActiveMode] = useState<TransformControlsMode>('translate')
  const [shadeMode, setShadeMode] = useState<ShadeMode>('solid')
  const [overlaysOpen, setOverlaysOpen] = useState(false)
  const [shadingOpen, setShadingOpen] = useState(false)
  const [showHelpers, setShowHelpers] = useState(true)
  const physicsAvailable = window.Game.editor?.physicsAvailable ?? false
  const [showPhysics, setShowPhysics] = useState(() => window.Game.editor?.showPhysics ?? false)
  const gameToggles = useGameToggles()
  // A game toggle's state is its own (get): redrawn after it's set
  const [, redraw] = useState(0)
  const overlaysRef = useDismiss(overlaysOpen, useCallback(() => setOverlaysOpen(false), []))
  const shadingRef = useDismiss(shadingOpen, useCallback(() => setShadingOpen(false), []))

  const setMode = (mode: TransformControlsMode) => {
    setActiveMode(mode)
    window.Game.editor?.trigger('setTransformMode', mode)
  }

  const setShadeModeHandler = (mode: ShadeMode) => {
    setShadeMode(mode)
    window.Game.editor?.trigger('setShadeMode', mode)
  }

  const toggleShowHelpers = (value: boolean) => {
    setShowHelpers(value)
    window.Game.editor?.setShowHelpers(value)
  }

  const toggleShowPhysics = (value: boolean) => {
    setShowPhysics(value)
    window.Game.editor?.setShowPhysics(value)
  }

  const shade = SHADE_MODES.find(({ mode }) => mode === shadeMode)!

  return (
    <>
      <div className={styles.palette} role="toolbar" aria-label="Transform tools">
        {TOOLS.map(({ mode, label, icon }) => (
          <button
            key={mode}
            title={label}
            aria-label={label}
            aria-pressed={activeMode === mode}
            className={`${styles.toolBtn}${activeMode === mode
              ? ` ${styles.active}`
              : ''}`}
            onClick={() => setMode(mode)}
          >
            <Icon name={icon} size={16} strokeWidth={2} />
          </button>
        ))}

        <span className={styles.separator} aria-hidden="true" />

        <div className={styles.popupAnchor} ref={overlaysRef}>
          <button
            title="Viewport overlays"
            aria-label="Viewport overlays"
            aria-expanded={overlaysOpen}
            className={`${styles.toolBtn}${overlaysOpen
              ? ` ${styles.on}`
              : ''}`}
            onClick={() => setOverlaysOpen(o => !o)}
          >
            <Icon name="overlays" size={16} strokeWidth={2} />
          </button>

          {overlaysOpen && (
            <div className={`${styles.popup} ${styles.popupLeft}`}>
              <div className={styles.popupSection}>Helpers</div>
              <label className={styles.popupRow}>
                <input
                  type="checkbox"
                  checked={showHelpers}
                  onChange={e => toggleShowHelpers(e.target.checked)}
                />
                Show Helpers
              </label>
              <div className={styles.popupSection}>Physics</div>
              <label
                className={styles.popupRow}
                title={physicsAvailable
                  ? 'Draw the physics world\'s colliders'
                  : 'The game has no physics world'}
              >
                <input
                  type="checkbox"
                  checked={showPhysics}
                  disabled={!physicsAvailable}
                  onChange={e => toggleShowPhysics(e.target.checked)}
                />
                Show Physics
              </label>
              {gameToggles.map(([section, toggles]) => (
                <div key={section}>
                  <div className={styles.popupSection}>{section}</div>
                  {toggles.map(toggle => (
                    <label key={toggle.id} className={styles.popupRow} title={toggle.title}>
                      <input
                        type="checkbox"
                        checked={toggle.get()}
                        onChange={(e) => {
                          toggle.set(e.target.checked)
                          redraw(n => n + 1)
                        }}
                      />
                      {toggle.label}
                    </label>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className={styles.viewControls}>
        <div className={styles.popupAnchor} ref={shadingRef}>
          <button
            className={styles.viewButton}
            title="Shading"
            aria-haspopup="true"
            aria-expanded={shadingOpen}
            onClick={() => setShadingOpen(o => !o)}
          >
            {shade.label.toUpperCase()}
            <Icon name="chevronDown" size={10} strokeWidth={2.5} />
          </button>
          {shadingOpen && (
            <div className={`${styles.popup} ${styles.popupRight}`} role="group" aria-label="Shading">
              {SHADE_MODES.map(({ mode, label, paths }) => (
                <button
                  key={mode}
                  aria-pressed={shadeMode === mode}
                  className={`${styles.popupOption}${shadeMode === mode
                    ? ` ${styles.selectedOption}`
                    : ''}`}
                  onClick={() => {
                    setShadeModeHandler(mode)
                    setShadingOpen(false)
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    {paths.map((d, i) => <path key={i} d={d} />)}
                  </svg>
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  )
}
