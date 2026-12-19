import type Game from '@mavonengine/core/Game'
import type { Object3D } from 'three'
import type { ImportedAsset } from '../src/shared'
import { BoxGeometry, Mesh, MeshBasicMaterial, PerspectiveCamera, Raycaster, Scene } from 'three'
import { describe, expect, it, vi } from 'vitest'
import { dropTarget, placeDropped } from '../src/drop'

const material: ImportedAsset = {
  id: 'Concrete049',
  kind: 'materials',
  name: 'Concrete 049',
  resolution: '1K',
  files: { color: '/c.jpg' },
  graph: 'ambientcg_Concrete049',
}

function fakeScene() {
  return {
    setProps: vi.fn(),
    entryOfObject3D: vi.fn((object: { userData: { sceneObjectId?: string } } | null) => {
      for (let o = object as Object3D | null; o; o = o.parent) {
        const data = o.userData as { sceneObjectId?: string, type?: string }
        if (data.sceneObjectId) {
          return {
            data: { id: data.sceneObjectId, type: data.type },
          }
        }
      }
      return undefined
    }),
  }
}

const hdri: ImportedAsset = {
  id: 'EveningSky049',
  kind: 'hdris',
  name: 'Evening Sky',
  resolution: '1K',
  files: { hdr: '/ambientcg/EveningSky049/e.exr' },
}

describe('placeDropped', () => {
  it('lights the scene with an HDRI, keeping how the last one was set', () => {
    const scene = {
      ...fakeScene(),
      settings: {
        environment: { resource: 'old', intensity: 2, rotation: 90 },
      },
      setSettings: vi.fn(),
    }
    expect(placeDropped({ activeScene: scene } as unknown as Game, hdri, {})).toBe('Lit the scene with Evening Sky')
    expect(scene.setSettings).toHaveBeenCalledWith({
      environment: {
        resource: 'ambientcg_EveningSky049',
        intensity: 2,
        background: true,
        rotation: 90,
      },
    })
  })

  it('gives the primitive it landed on its material graph', () => {
    const scene = fakeScene()
    const message = placeDropped({ activeScene: scene } as unknown as Game, material, {
      object: { id: 'ground', type: 'Primitive:Plane' },
    })
    expect(scene.setProps).toHaveBeenCalledWith('ground', { materialGraph: 'ambientcg_Concrete049' })
    expect(message).toBe('Gave ground the material ambientcg_Concrete049')
  })

  it('says why it can\'t place it', () => {
    const scene = fakeScene()
    const game = { activeScene: scene } as unknown as Game
    expect(() => placeDropped(game, material, {})).toThrow(/Drop it on a primitive/)
    expect(() => placeDropped(game, material, {
      object: { id: 'm', type: 'Model' },
    })).toThrow(/Drop it on a primitive/)
    expect(() => placeDropped({} as Game, material, {
      object: { id: 'ground', type: 'Primitive:Plane' },
    })).toThrow(/Open a scene/)
    expect(scene.setProps).not.toHaveBeenCalled()
  })
})

describe('dropTarget', () => {
  it('finds the scene object under the cursor, past helpers', () => {
    const camera = new PerspectiveCamera(60, 1, 0.1, 100)
    camera.position.set(0, 5, 5)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld()

    const scene = new Scene()
    const box = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial())
    box.userData = { sceneObjectId: 'box_1', type: 'Primitive:Box' }
    // A helper in front of it, not part of the scene file
    const helper = new Mesh(new BoxGeometry(0.2, 0.2, 0.2), new MeshBasicMaterial())
    helper.position.set(0, 2.5, 2.5)
    scene.add(box, helper)
    scene.updateMatrixWorld()

    const game = {
      canvas: {
        getBoundingClientRect: () => ({
          left: 0,
          top: 0,
          width: 200,
          height: 200,
        }),
      },
      camera: { instance: camera },
      rayCaster: new Raycaster(),
      scene,
      activeScene: fakeScene(),
    } as unknown as Game

    expect(dropTarget(game, 100, 100).object).toEqual({ id: 'box_1', type: 'Primitive:Box' })
    expect(dropTarget(game, 0, 100).object).toBeUndefined()
  })
})
