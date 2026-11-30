import { Color, Scene, Texture } from 'three'
import { describe, expect, it } from 'vitest'
import { applySceneSettings } from '../../src/Scene/sceneSettings'

describe('applySceneSettings', () => {
  it('lights the scene with the environment map, and shows it behind when asked', () => {
    const scene = new Scene()
    const sky = new Texture()
    const applied = applySceneSettings(scene, {
      background: '#123456',
      environment: {
        resource: 'sky',
        intensity: 0.5,
        background: true,
        blur: 0.2,
        rotation: 90,
        tilt: 30,
      },
    }, { sky })

    expect(applied).toBe(sky)
    expect(scene.environment).toBe(sky)
    expect(scene.environmentIntensity).toBe(0.5)
    expect(scene.environmentRotation.y).toBeCloseTo(Math.PI / 2)
    expect(scene.environmentRotation.x).toBeCloseTo(Math.PI / 6)
    expect(scene.environmentRotation.order).toBe('YXZ')
    // The background turns with the light
    expect(scene.backgroundRotation.toArray()).toEqual(scene.environmentRotation.toArray())
    // In place of the color
    expect(scene.background).toBe(sky)
    expect(scene.backgroundBlurriness).toBe(0.2)
    expect(scene.backgroundIntensity).toBe(0.5)
  })

  it('keeps the background color when the map only lights the scene', () => {
    const scene = new Scene()
    const sky = new Texture()
    applySceneSettings(scene, {
      background: '#ff0000',
      environment: { resource: 'sky' },
    }, { sky })
    expect(scene.environment).toBe(sky)
    expect(scene.environmentIntensity).toBe(1)
    expect((scene.background as Color).getHexString()).toBe('ff0000')
  })

  it('takes away the map it put there, but not one the game set itself', () => {
    const scene = new Scene()
    const sky = new Texture()
    const applied = applySceneSettings(scene, {
      environment: { resource: 'sky', background: true },
    }, { sky })
    expect(applySceneSettings(scene, {}, { sky }, applied)).toBeUndefined()
    expect(scene.environment).toBeNull()
    expect(scene.background).toBeNull()

    const own = new Texture()
    scene.environment = own
    applySceneSettings(scene, {}, { sky }, applied)
    expect(scene.environment).toBe(own)
  })

  it('waits for a map that isn\'t loaded yet, or isn\'t a texture', () => {
    const scene = new Scene()
    expect(applySceneSettings(scene, {
      environment: { resource: 'sky' },
    }, {})).toBeUndefined()
    expect(applySceneSettings(scene, {
      environment: { resource: 'tree' },
    }, {
      tree: { scene: {} },
    })).toBeUndefined()
    expect(scene.environment).toBeNull()
  })

  it('sets the color and fog as before', () => {
    const scene = new Scene()
    applySceneSettings(scene, {
      background: '#87ceeb',
      fog: { color: '#ffffff', density: 0.02 },
    }, {})
    expect(scene.background).toBeInstanceOf(Color)
    expect(scene.fog).toMatchObject({ density: 0.02 })
    applySceneSettings(scene, {}, {})
    expect(scene.background).toBeNull()
    expect(scene.fog).toBeNull()
  })
})
