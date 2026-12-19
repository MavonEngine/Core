import type { GraphData } from '@mavonengine/core/Graph/types'
import Game from '@mavonengine/core/Game'
import { GraphPreview } from '@mavonengine/core/Graph/Logic/GraphPreview'
import { LOGIC_GRAPH_TYPE } from '@mavonengine/core/Graph/Logic/logicGraphObject'
import { PARTICLE_EFFECT_TYPE } from '@mavonengine/core/Particles/ParticleEffectObject'
import { particleChoices } from '@mavonengine/core/Particles/System/ParticlePreviewRegistry'
import { useEffect, useRef, useState } from 'react'
import { AmbientLight, GridHelper, PerspectiveCamera, Scene } from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { WebGPURenderer } from 'three/webgpu'
import { themeColor } from '../theme'
import styles from './Graphs.module.css'

/** Lines of the graph's log the preview keeps */
const LOG_LINES = 5

/** The effect of the Particle Effect object a Logic Graph object running `graph` acts on in the scene, if any */
function sceneSelfEffect(graph: string): string {
  const scene = Game.instance().activeScene
  for (const entry of scene?.getEntries() ?? []) {
    if (entry.data.type !== LOGIC_GRAPH_TYPE || entry.data.props?.graph !== graph)
      continue
    const target = scene?.get(String(entry.data.props?.target ?? ''))
    if (target?.data.type === PARTICLE_EFFECT_TYPE && typeof target.data.props?.effect === 'string')
      return target.data.props.effect
  }
  return ''
}

/**
 * A logic graph running by itself, in a world of its own: the particle effects it spawns, plays and bursts, and Self
 * (a particle effect, or a box) as it moves. It starts over on every change to the graph. Keys pressed on it go to
 * the graph's On Key nodes; Send fires its On Message nodes. The scene isn't touched
 */
export default function LogicPreview({ graph, version, broken }: { graph: GraphData, version: string, broken: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const previewRef = useRef<GraphPreview>(null)
  const [self, setSelf] = useState(() => sceneSelfEffect(graph.name))
  const [restarts, setRestarts] = useState(0)
  const [message, setMessage] = useState('')
  const [log, setLog] = useState<string[]>([])
  const [error, setError] = useState<string>()
  // The graph as of `version`, read when it changes
  const graphRef = useRef(graph)
  graphRef.current = graph

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas)
      return

    const preview = new GraphPreview()
    previewRef.current = preview
    const scene = new Scene()
    scene.add(new AmbientLight(0xFFFFFF, 1))
    const grid = new GridHelper(20, 20, themeColor('--line-control', '#555'), themeColor('--line', '#333'))
    scene.add(grid, preview.root)

    const camera = new PerspectiveCamera(50, 1, 0.05, 200)
    camera.position.set(6, 5, 9)
    const controls = new OrbitControls(camera, canvas)
    controls.target.set(0, 1, 0)
    controls.enableDamping = true
    controls.update()

    // The particles' materials are TSL, which only this renderer draws. On the game's backend
    const renderer = new WebGPURenderer({ canvas, antialias: true, forceWebGL: !Game.instance().renderer.isWebGPU })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setClearColor(themeColor('--panel-inset', 'black'))
    let stopped = false
    void renderer.init().then(() => {
      if (stopped)
        return
      let last = performance.now()
      void renderer.setAnimationLoop((now) => {
        // Not more than a tenth of a second at once, e.g. after the tab was hidden
        const delta = Math.min(0.1, (now - last) / 1000)
        last = now
        preview.update(delta)
        controls.update()
        renderer.render(scene, camera)
      })
    })

    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry!.contentRect
      if (!width || !height)
        return
      camera.aspect = width / height
      camera.updateProjectionMatrix()
      renderer.setSize(width, height, false)
    })
    observer.observe(canvas)

    return () => {
      stopped = true
      observer.disconnect()
      void renderer.setAnimationLoop(null)
      controls.dispose()
      preview.dispose()
      grid.dispose()
      void renderer.dispose()
      previewRef.current = null
    }
  }, [])

  // Start over when the graph changes, Self changes or Restart is pressed. A graph with problems leaves the last running
  useEffect(() => {
    const preview = previewRef.current
    if (!preview || broken)
      return
    try {
      setLog([])
      preview.run(graphRef.current, {
        selfEffect: self || undefined,
        log: line => setLog(lines => [...lines, line].slice(-LOG_LINES)),
      })
      setError(undefined)
    }
    catch (err) {
      setError((err as Error).message)
    }
  }, [version, self, restarts, broken])

  const send = () => {
    if (message)
      previewRef.current?.message(message, 0)
  }

  return (
    <div className={styles.previewFill}>
      <canvas
        ref={canvasRef}
        className={styles.preview}
        tabIndex={0}
        title="Drag to orbit, scroll to zoom. Keys pressed here go to the graph"
        onKeyDown={(e) => {
          // The graph's, not the editor's shortcuts
          e.stopPropagation()
          previewRef.current?.trigger('keydown', { code: e.code })
        }}
      />
      <div className={styles.logicPreviewBar}>
        <label>
          Self
          {' '}
          <select value={self} onChange={e => setSelf(e.target.value)}>
            <option value="">Box</option>
            {particleChoices().map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
          </select>
        </label>
        <button type="button" onClick={() => setRestarts(n => n + 1)}>Restart</button>
        <input
          placeholder="message"
          value={message}
          size={10}
          onChange={e => setMessage(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Enter')
              send()
          }}
        />
        <button type="button" disabled={!message} onClick={send}>Send</button>
      </div>
      {(error || log.length > 0) && (
        <div className={styles.logicPreviewLog}>
          {error
            ? <div className={styles.issue}>{error}</div>
            : log.map((line, i) => <div key={`${i}${line}`}>{line}</div>)}
        </div>
      )}
    </div>
  )
}
