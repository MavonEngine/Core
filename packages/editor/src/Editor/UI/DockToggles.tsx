import type { RefObject } from 'react'
import type { PanelImperativeHandle, PanelSize } from 'react-resizable-panels'
import type { IconName } from './Icon'
import { useCallback, useState } from 'react'
import { usePanelRef } from 'react-resizable-panels'
import styles from './DockToggles.module.css'
import Icon from './Icon'

export interface Dock {
  ref: RefObject<PanelImperativeHandle | null>
  open: boolean
  /** Pass to the Panel's `onResize`, so `open` follows the panel being dragged shut or open too */
  onResize(size: PanelSize): void
}

/** A collapsible dock's panel ref and whether it is open */
export function useDock(): Dock {
  const ref = usePanelRef()
  const [open, setOpen] = useState(true)
  const onResize = useCallback((size: PanelSize) => setOpen(size.inPixels > 0), [])
  return { ref, open, onResize }
}

function toggle(dock: Dock) {
  const panel = dock.ref.current
  if (!panel)
    return
  if (panel.isCollapsed())
    panel.expand()
  else
    panel.collapse()
}

/** Buttons that show and hide the editor's docks, lit while the dock is open, so a collapsed one can be found again */
export default function DockToggles({ left, bottom, right, disabled }: { left: Dock, bottom: Dock, right: Dock, disabled?: boolean }) {
  const buttons: { label: string, icon: IconName, dock: Dock }[] = [
    { label: 'left panel', icon: 'dockLeft', dock: left },
    { label: 'bottom panel', icon: 'dockBottom', dock: bottom },
    { label: 'right panel', icon: 'dockRight', dock: right },
  ]

  return (
    <div className={styles.toggles} role="group" aria-label="Panels">
      {buttons.map(({ label, icon, dock }) => (
        <button
          key={icon}
          className={styles.toggle}
          aria-pressed={dock.open}
          aria-label={`Toggle ${label}`}
          title={`${dock.open
            ? 'Hide'
            : 'Show'} ${label}`}
          disabled={disabled}
          onClick={() => toggle(dock)}
        >
          <Icon name={icon} size={16} />
        </button>
      ))}
    </div>
  )
}
