import { ENGINE_VERSION } from '@mavonengine/core/BaseGame'
import { useEffect, useState } from 'react'
import { version } from '../../../package.json' with { type: 'json' }
import ControllerDebug from './Controllers/ControllerDebug'
import { useGamepads } from './Controllers/useGamepads'
import Icon from './Icon'
import { describeConnectError } from './Network/format'
import styles from './StatusBar.module.css'
import { useActiveScene } from './useActiveScene'
import { useSceneStats } from './useSceneStats'
import Window from './Window'

export default function StatusBar() {
  const stats = useSceneStats()
  const gamepads = useGamepads()
  const [controllerDebugOpen, setControllerDebugOpen] = useState(false)
  const scene = useActiveScene()
  const refused = useConnectionRefused()

  return (
    <footer className={styles.statusBar}>
      <span
        className={styles.scene}
        title={scene
          ? `scenes/${scene.file}.json`
          : 'No scene loaded'}
      >
        {`● ${scene?.name ?? 'no scene'}`}
      </span>
      {refused && (
        <span className={styles.warning} title={refused.detail} role="status">
          {`⚠ Server ${refused.short}`}
        </span>
      )}
      <span>
        {'FPS '}
        <span className={stats.fps < 30
          ? styles.fpsLow
          : styles.fpsOk}
        >
          {stats.fps}
        </span>
      </span>
      <Stat label="Tris" value={stats.triangles.toLocaleString()} />
      <Stat label="Draw calls" value={stats.drawCalls} />
      <span className={styles.spacer} />
      <Stat label="Objects" value={stats.objects} />
      <Stat label="Materials" value={stats.materials} />
      <Stat label="Textures" value={stats.textures} />
      <button
        className={styles.statButton}
        title="Controller input"
        aria-label="Controller input"
        aria-pressed={controllerDebugOpen}
        onClick={() => setControllerDebugOpen(open => !open)}
      >
        <Icon name="gamepad" size={14} strokeWidth={2} />
        <span className={styles.value}>{gamepads.length}</span>
      </button>
      <span className={styles.versions}>
        {`Editor v${version} · MavonEngine v${ENGINE_VERSION}`}
      </span>
      {controllerDebugOpen && (
        <Window
          title="Controller Input"
          storageKey="controller-input"
          defaultWidth={420}
          defaultHeight={560}
          minWidth={340}
          onClose={() => setControllerDebugOpen(false)}
        >
          <ControllerDebug />
        </Window>
      )}
    </footer>
  )
}

function Stat({ label, value }: { label: string, value: string | number }) {
  return (
    <span>
      {`${label} `}
      <span className={styles.value}>{value}</span>
    </span>
  )
}

/** Why the server turned this tab's connection away, checked every second, so it shows even with the Network panel closed */
function useConnectionRefused() {
  const [refused, setRefused] = useState<ReturnType<typeof describeConnectError>>()

  useEffect(() => {
    const read = () => {
      const network = window.Game.network
      const error = network && !network.connected
        ? network.connectError
        : null
      const next = error
        ? describeConnectError(error)
        : undefined
      // Same object while nothing changed, so the bar doesn't render every second
      setRefused(previous => previous?.short === next?.short
        ? previous
        : next)
    }
    read()
    const timer = setInterval(read, 1000)
    return () => clearInterval(timer)
  }, [])

  return refused
}
