import Game from '@mavonengine/core/Game'
import { createParticleEffect, getParticle } from '@mavonengine/core/Particles/System/ParticlePreviewRegistry'
import { useEffect, useRef } from 'react'
import { PerspectiveCamera, Scene, Vector3 } from 'three'
import { WebGPURenderer } from 'three/webgpu'
import { themeColor } from '../theme'
import styles from './ModelViewer.module.css'

/** A registered particle effect playing by itself, all its emitters, in its own renderer */
export default ({ particleName }: { particleName: string }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    const entry = getParticle(particleName)
    if (!canvas || !entry)
      return

    const previewScene = new Scene()
    const effect = createParticleEffect(particleName, new Vector3())
    if (!effect)
      return
    // Away from the scene: its colliders aren't here, the effect's own ground is
    effect.collideWithScene = false
    // Emitters add themselves to the game's scene: into the preview's instead, also ones the effect adds later
    const adopt = () => effect.emitters.forEach((emitter) => {
      if (emitter.mesh.parent !== previewScene)
        previewScene.add(emitter.mesh)
    })
    adopt()

    const camera = new PerspectiveCamera(50, 1, 0.01, 200)
    camera.position.set(...entry.preview.cameraPosition)
    camera.lookAt(...entry.preview.cameraTarget)

    // The particles' materials are TSL, which only this renderer draws. On the game's backend
    const renderer = new WebGPURenderer({ canvas, antialias: true, forceWebGL: !Game.instance().renderer.isWebGPU })
    renderer.setPixelRatio(Game.instance().sizes.pixelRatio)
    renderer.setClearColor(themeColor('--panel-inset', 'black'))
    void renderer.init()

    const onUpdate = (delta: number) => {
      effect.update(delta)
      adopt()
      if (renderer.hasInitialized())
        renderer.render(previewScene, camera)
    }
    Game.instance().onUpdate(onUpdate)

    const observer = new ResizeObserver(([entry]) => {
      const { width: w, height: h } = entry.contentRect
      if (w === 0 || h === 0)
        return
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      renderer.setSize(w, h, false)
    })
    observer.observe(canvas)

    return () => {
      Game.instance().unregisterOnUpdate(onUpdate)
      observer.disconnect()
      effect.destroy()
      previewScene.clear()
      void renderer.dispose()
    }
  }, [particleName])

  return (
    <div className={styles.viewer}>
      <div className={styles.canvasWrapper}>
        <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block' }} />
      </div>
    </div>
  )
}
