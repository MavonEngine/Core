import { useEffect, useState } from 'react'

export interface ActiveScene {
  name: string
  /** The scene file, without `scenes/` or `.json` */
  file: string
  dirty: boolean
}

/** Name and unsaved state of the active scene */
export function useActiveScene(): ActiveScene | undefined {
  const [state, setState] = useState<ActiveScene>()

  useEffect(() => {
    const read = () => {
      const scene = window.Game.activeScene
      if (!scene) {
        setState(undefined)
        return
      }
      const next = {
        name: scene.name,
        file: scene.source ?? 'main',
        dirty: scene.isDirty(),
      }
      // The same object while nothing changed, so the bars don't render every second
      setState(previous => previous && previous.name === next.name && previous.file === next.file && previous.dirty === next.dirty
        ? previous
        : next)
    }
    read()
    const timer = setInterval(read, 1000)
    window.Game.editor?.on('sceneSaved', read)
    window.Game.editor?.on('sceneChanged', read)
    return () => {
      clearInterval(timer)
      window.Game.editor?.off('sceneSaved', read)
      window.Game.editor?.off('sceneChanged', read)
    }
  }, [])

  return state
}
