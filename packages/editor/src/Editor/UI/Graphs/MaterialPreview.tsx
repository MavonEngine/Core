import type { Material } from 'three'
import Game from '@mavonengine/core/Game'
import { useEffect, useRef } from 'react'
import { AmbientLight, DirectionalLight, Mesh, PerspectiveCamera, Scene, SphereGeometry } from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { WebGPURenderer } from 'three/webgpu'
import styles from './Graphs.module.css'

/**
 * A sphere drawn with `material`, in its own renderer on the game's backend. It turns slowly until you take over: drag
 * to rotate around it, scroll to zoom, double-click to go back to the start. `fill` takes its container's whole size,
 * otherwise it is a square as wide as its container
 */
export default function MaterialPreview({ material, fill }: { material?: Material, fill?: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const meshRef = useRef<Mesh>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas)
      return

    const scene = new Scene()
    scene.add(new AmbientLight(0xFFFFFF, 0.5))
    const key = new DirectionalLight(0xFFFFFF, 2.5)
    key.position.set(3, 4, 5)
    scene.add(key)
    const rim = new DirectionalLight(0x9DC4FF, 1)
    rim.position.set(-4, 1, -3)
    scene.add(rim)

    // Enough vertices for a displacement map to show
    const geometry = new SphereGeometry(1, 384, 192)
    const mesh = new Mesh(geometry)
    meshRef.current = mesh
    scene.add(mesh)

    const camera = new PerspectiveCamera(35, 1, 0.1, 20)
    camera.position.set(0, 0.4, 4.2)
    camera.lookAt(0, 0, 0)

    const controls = new OrbitControls(camera, canvas)
    controls.enableDamping = true
    controls.enablePan = false
    // From just off the surface to well back; the far plane is at 20
    controls.minDistance = 1.3
    controls.maxDistance = 12
    controls.saveState()
    // The sphere turns by itself until it is dragged or zoomed
    let spinning = true
    const takeOver = () => {
      spinning = false
    }
    controls.addEventListener('start', takeOver)
    const reset = () => {
      controls.reset()
      mesh.rotation.set(0, 0, 0)
      spinning = true
    }
    canvas.addEventListener('dblclick', reset)

    const renderer = new WebGPURenderer({
      canvas,
      antialias: true,
      alpha: true,
      forceWebGL: !Game.instance().renderer.isWebGPU,
    })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    let stopped = false
    void renderer.init().then(() => {
      if (stopped)
        return
      let last = performance.now()
      void renderer.setAnimationLoop((now) => {
        if (spinning)
          mesh.rotation.y += (now - last) / 1000 * 0.4
        last = now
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
      canvas.removeEventListener('dblclick', reset)
      controls.removeEventListener('start', takeOver)
      controls.dispose()
      geometry.dispose()
      void renderer.dispose()
      meshRef.current = null
    }
  }, [])

  useEffect(() => {
    if (meshRef.current && material)
      meshRef.current.material = material
  }, [material])

  return (
    <div className={fill ? styles.previewFill : styles.previewBox}>
      <canvas ref={canvasRef} className={styles.preview} title="Drag to rotate, scroll to zoom, double-click to reset" />
    </div>
  )
}
