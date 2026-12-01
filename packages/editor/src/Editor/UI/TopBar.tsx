import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'
import Icon from './Icon'
import styles from './TopBar.module.css'
import { useActiveScene } from './useActiveScene'

/** The editor's title bar: the scene being edited, whether it is saved, the server connection and Save. `children` go before the server pill */
export default function TopBar({ children }: { children?: ReactNode }) {
  const scene = useActiveScene()
  const saveState = useSaveState()

  return (
    <header className={styles.topBar}>
      <div className={styles.brand}>
        <span className={styles.logo}>
          <Icon name="layers" size={16} color="var(--accent-text)" />
        </span>
        <span className={styles.name}>MavonEngine</span>
        <span className={styles.separator}>/</span>
        <span className={styles.path}>
          {scene
            ? `scenes/${scene.file}.json`
            : 'no scene'}
        </span>
        {scene?.dirty && <span className={styles.unsaved} title="Unsaved changes">● unsaved</span>}
      </div>

      <div className={styles.spacer} />

      {children}

      <ServerPill />

      <button
        className={styles.saveButton}
        disabled={!scene || saveState.saving}
        title={saveState.error
          ? `Save failed: ${saveState.error}`
          : 'Save scene (Ctrl+S)'}
        onClick={() => void window.Game.editor?.saveScene()}
      >
        <Icon name="save" size={14} strokeWidth={2} />
        {saveState.saving
          ? 'Saving…'
          : 'Save'}
      </button>
    </header>
  )
}

function useSaveState() {
  const [saveState, setSaveState] = useState<{ saving?: boolean, error?: string }>({})

  useEffect(() => {
    const editor = window.Game.editor
    const saving = () => setSaveState({ saving: true })
    const saved = () => setSaveState({})
    const failed = ({ error }: { error: string }) => setSaveState({ error })
    editor?.on('sceneSaving', saving)
    editor?.on('sceneSaved', saved)
    editor?.on('sceneSaveFailed', failed)
    return () => {
      editor?.off('sceneSaving', saving)
      editor?.off('sceneSaved', saved)
      editor?.off('sceneSaveFailed', failed)
    }
  }, [])

  return saveState
}

/** This tab's connection to the game server, read twice a second */
function useServerConnection() {
  const read = () => {
    const network = window.Game.network
    if (!network)
      return undefined
    return { connected: network.connected, ping: network.ping }
  }
  const [connection, setConnection] = useState(read)

  useEffect(() => {
    const timer = setInterval(() => setConnection((previous) => {
      const next = read()
      return previous?.connected === next?.connected && previous?.ping === next?.ping
        ? previous
        : next
    }), 500)
    return () => clearInterval(timer)
  }, [])

  return connection
}

function ServerPill() {
  const connection = useServerConnection()
  const label = !connection
    ? 'NO SERVER'
    : connection.connected
      ? `SERVER · CONNECTED${connection.ping
        ? ` · ${Math.round(connection.ping)} ms`
        : ''}`
      : 'SERVER · OFFLINE'

  return (
    <div className={styles.serverPill} role="status">
      <span className={connection?.connected
        ? styles.dotOn
        : styles.dotOff}
      >
        ●
      </span>
      <span className={styles.serverLabel}>{label}</span>
    </div>
  )
}
