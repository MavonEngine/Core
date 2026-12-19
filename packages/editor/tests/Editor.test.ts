import Game from '@mavonengine/core/Game'
import { Matrix4, Mesh, Object3D, Vector3 } from 'three'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import Editor from '../src/Editor'
import { getEditorPanels } from '../src/Editor/panels'

/**
 * Create by claude 4.6
 */

// Provide minimal DOM globals for the node test environment
beforeAll(() => {
  globalThis.window = {
    innerWidth: 800,
    innerHeight: 600,
    addEventListener: vi.fn(),
  } as never
  const mockBody = {
    removeAttribute: vi.fn(),
  }
  const mockElement = {
    classList: {
      add: vi.fn(),
    },
    style: {},
    textContent: '',
    appendChild: vi.fn(),
    addEventListener: vi.fn(),
  }
  globalThis.document = {
    getElementsByTagName: () => [mockBody],
    createElement: vi.fn().mockReturnValue(mockElement),
    body: {
      contains: vi.fn().mockReturnValue(false),
      appendChild: vi.fn(),
    },
  } as never
})

vi.mock('../src/Editor/EditorCameraControls', () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      enabled: true,
      update: vi.fn(),
      dispose: vi.fn(),
    }
  }),
}))

vi.mock('../src/Editor/Brushes/BrushTool', () => ({
  default: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    this.active = false
    this.update = vi.fn()
    this.dispose = vi.fn()
    this.clearHistory = vi.fn()
  }),
}))

vi.mock('three/examples/jsm/tsl/display/OutlineNode.js', async () => {
  const { float } = await import('three/tsl')
  return {
    outline: vi.fn(() => ({
      selectedObjects: [] as Object3D[],
      visibleEdge: float(0),
      hiddenEdge: float(0),
      dispose: vi.fn(),
    })),
  }
})

vi.mock('three/examples/jsm/controls/TransformControls.js', () => ({
  TransformControls: vi.fn().mockImplementation(function () {
    return {
      addEventListener: vi.fn(),
      getHelper: vi.fn().mockReturnValue(new Object3D()),
      setMode: vi.fn(),
      setColors: vi.fn(),
      attach: vi.fn(),
      detach: vi.fn(),
    }
  }),
}))

vi.mock('../src/Editor/mount', () => ({
  mountEditorUI: vi.fn().mockReturnValue({
    unmount: vi.fn(),
  }),
}))

vi.mock('@mavonengine/core/Game', () => ({
  default: {
    instance: vi.fn(),
  },
}))

function createMockGame() {
  return {
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    trigger: vi.fn(),
    on: vi.fn(),
    world: {
      destroy: vi.fn(),
      add: vi.fn(),
      entities: {
        items: new Map(),
      },
    },
    activeScene: undefined as never,
    openScene: vi.fn().mockRejectedValue(new Error('no scene file')),
    loadScene: vi.fn<(data: { objects: unknown[] }, source: string) => void>(),
    scene: {
      traverse: vi.fn(),
      clear: vi.fn(),
      add: vi.fn(),
      remove: vi.fn(),
      children: [] as Object3D[],
    },
    contextMenuAbort: {
      abort: vi.fn(),
    },
    uiRoot: {
      innerHTML: '',
      style: { opacity: '' },
    },
    camera: {
      rig: {
        position: {
          set: vi.fn(),
        },
        quaternion: {
          identity: vi.fn(),
        },
      },
      instance: {
        position: {
          set: vi.fn(),
          x: 0,
          y: 0,
          z: 0,
        },
        rotation: {
          set: vi.fn(),
        },
        rotateY: vi.fn(),
        rotateX: vi.fn(),
        getWorldDirection: vi.fn().mockReturnValue(new Vector3()),
        quaternion: {
          setFromRotationMatrix: vi.fn(),
        },
        projectionMatrix: new Matrix4(),
        matrixWorldInverse: new Matrix4(),
      },
    },
    renderer: {
      addEffect: vi.fn(() => vi.fn()),
    },
    sizes: { width: 800, height: 600 },
    canvas: {
      getBoundingClientRect: vi.fn().mockReturnValue({
        left: 0,
        top: 0,
        width: 800,
        height: 600,
      }),
    },
    input: {
      on: vi.fn<(event: string, callback: (event: Event) => void) => void>(),
      getPointerWorldPosition: vi.fn(),
    },
    resources: {
      items: {} as Record<string, object>,
      on: vi.fn<(event: string, callback: () => void) => void>(),
      off: vi.fn(),
    },
    editor: undefined as Editor | undefined,
  }
}

describe('editor', () => {
  let mockGame: ReturnType<typeof createMockGame>

  beforeEach(() => {
    mockGame = createMockGame()
    vi.mocked(Game.instance).mockReturnValue(mockGame as never)
  })

  describe('registerListener', () => {
    it('registers a keydown listener on the input manager', () => {
      Editor.registerListener()

      expect(mockGame.input.on).toHaveBeenCalledWith('keydown', expect.any(Function))
    })

    it('creates an Editor and assigns it when Insert key is pressed', () => {
      expect(mockGame.editor).toBeUndefined()

      Editor.registerListener()

      const [[, callback]] = vi.mocked(mockGame.input.on).mock.calls.filter(([event]) => event === 'keydown')
      callback({ code: 'Insert' } as KeyboardEvent)

      expect(mockGame.editor).toBeInstanceOf(Editor)
    })

    it('creates an Editor and assigns it when Period key is pressed', () => {
      expect(mockGame.editor).toBeUndefined()

      Editor.registerListener()

      const [[, callback]] = vi.mocked(mockGame.input.on).mock.calls.filter(([event]) => event === 'keydown')
      callback({ code: 'Period' } as KeyboardEvent)

      expect(mockGame.editor).toBeInstanceOf(Editor)
    })

    it('does not create an Editor for other keys', () => {
      Editor.registerListener()

      const [[, callback]] = vi.mocked(mockGame.input.on).mock.calls.filter(([event]) => event === 'keydown')
      callback({ code: 'Space' } as KeyboardEvent)

      expect(mockGame.editor).toBeUndefined()
    })
  })

  describe('constructor', () => {
    it('lists the categories of assets loaded after it booted', () => {
      mockGame.resources.items = {
        tree: { scene: {} },
      }
      const editor = new Editor()
      expect(editor.availableAssetCategories).toEqual(['Object'])

      const [[, onAdded]] = vi.mocked(mockGame.resources.on).mock.calls.filter(([event]) => event === 'assetsAdded')
      class Texture {}
      mockGame.resources.items.bark = new Texture()
      onAdded()

      expect(editor.availableAssetCategories).toEqual(['Object', 'Texture'])
    })

    it('logs a boot message', () => {
      const _editor = new Editor()

      expect(mockGame.logger.info).toHaveBeenCalledWith('Booting Editor')
    })

    it('triggers editorBoot with itself', () => {
      const editor = new Editor()

      expect(mockGame.trigger).toHaveBeenCalledWith('editorBoot', editor)
    })

    it('triggers uiDestroy', () => {
      const _editor = new Editor()

      expect(mockGame.trigger).toHaveBeenCalledWith('uiDestroy', expect.anything())
    })

    it('destroys the world', () => {
      const _editor = new Editor()

      expect(mockGame.world.destroy).toHaveBeenCalled()
    })

    it('traverses and clears the scene', () => {
      const _editor = new Editor()

      expect(mockGame.scene.traverse).toHaveBeenCalled()
      expect(mockGame.scene.clear).toHaveBeenCalled()
    })

    it('aborts the context menu signal', () => {
      const _editor = new Editor()

      expect(mockGame.contextMenuAbort.abort).toHaveBeenCalled()
    })

    it('adds the selection outline as a render effect', () => {
      const _editor = new Editor()

      expect(mockGame.renderer.addEffect).toHaveBeenCalledWith('editor-outline', expect.any(Function))
    })

    it('sets the camera position', () => {
      const _editor = new Editor()

      expect(mockGame.camera.instance.position.set).toHaveBeenCalledWith(20, 10, 20)
    })

    it('resets the camera rig a game may have moved', () => {
      const _editor = new Editor()

      expect(mockGame.camera.rig.position.set).toHaveBeenCalledWith(0, 0, 0)
      expect(mockGame.camera.rig.quaternion.identity).toHaveBeenCalled()
    })

    it('registers mousedown and keydown listeners on input', () => {
      const _editor = new Editor()

      const events = vi.mocked(mockGame.input.on).mock.calls.map(([event]) => event)
      expect(events).toContain('mousedown')
      expect(events).toContain('keydown')
    })
  })

  describe('update', () => {
    it('delegates to cameraControls.update with the given delta', () => {
      const editor = new Editor()

      editor.update(0.016)

      expect(editor.cameraControls.update).toHaveBeenCalledWith(0.016)
    })
  })

  describe('destroy', () => {
    it('unmounts the react root', () => {
      const editor = new Editor()
      const mockUnmount = vi.fn()
      editor.reactRoot = { unmount: mockUnmount } as never

      editor.destroy()

      expect(mockUnmount).toHaveBeenCalled()
    })

    it('disposes the outline pass', () => {
      const editor = new Editor()
      editor.reactRoot = {
        unmount: vi.fn(),
      } as never

      editor.destroy()

      expect(editor.outlinePass.dispose).toHaveBeenCalled()
    })
  })

  describe('handleCanvasClick', () => {
    it('selects the raycasted object on left click', () => {
      const mockObject = new Object3D()
      mockGame.input.getPointerWorldPosition = vi.fn().mockReturnValue(mockObject)
      const editor = new Editor()
      const selectedCb = vi.fn()
      editor.on('objectSelected', selectedCb)

      editor['handleCanvasClick']({ button: 0 } as MouseEvent)

      expect(editor.activeItem).toBe(mockObject)
      expect(selectedCb).toHaveBeenCalledWith(mockObject)
      expect(editor.outlinePass.selectedObjects).toContain(mockObject)
    })

    it('clears the active item when left click hits nothing', () => {
      mockGame.input.getPointerWorldPosition = vi.fn().mockReturnValue(undefined)
      const editor = new Editor()
      editor.activeItem = new Object3D()

      editor['handleCanvasClick']({ button: 0 } as MouseEvent)

      expect(editor.activeItem).toBeNull()
    })

    it('ignores non-left-click buttons', () => {
      mockGame.input.getPointerWorldPosition = vi.fn()
      const editor = new Editor()

      editor['handleCanvasClick']({ button: 2 } as MouseEvent)

      expect(mockGame.input.getPointerWorldPosition).not.toHaveBeenCalled()
      expect(editor.activeItem).toBeUndefined()
    })
  })

  describe('handleItemDelete (via keydown listener)', () => {
    function getDeleteKeydownCallback() {
      // handleItemDelete registers the only keydown listener in the constructor
      const keydownCalls = vi.mocked(mockGame.input.on).mock.calls.filter(([event]) => event === 'keydown')
      return keydownCalls.at(-1)![1]
    }

    it('removes the active item from the scene on Delete', () => {
      const editor = new Editor()
      const callback = getDeleteKeydownCallback()

      const mockObject = new Object3D()
      mockObject.parent = mockGame.scene as never
      editor.activeItem = mockObject

      callback({ code: 'Delete' } as KeyboardEvent)

      expect(mockGame.scene.remove).toHaveBeenCalledWith(mockObject)
    })

    it('clears outlinePass selection and activeItem on Delete', () => {
      const editor = new Editor()
      const callback = getDeleteKeydownCallback()

      const mockObject = new Object3D()
      mockObject.parent = mockGame.scene as never
      editor.activeItem = mockObject
      editor.outlinePass.selectedObjects = [mockObject]

      callback({ code: 'Delete' } as KeyboardEvent)

      expect(editor.outlinePass.selectedObjects).toEqual([])
      expect(editor.activeItem).toBeNull()
    })

    it('traverses up to the scene root before removing', () => {
      const editor = new Editor()
      const callback = getDeleteKeydownCallback()

      const child = new Object3D()
      const parent = new Object3D()
      parent.parent = mockGame.scene as never
      child.parent = parent
      editor.activeItem = child

      callback({ code: 'Delete' } as KeyboardEvent)

      expect(mockGame.scene.remove).toHaveBeenCalledWith(parent)
    })

    it('does nothing when there is no active item', () => {
      const editor = new Editor()
      const callback = getDeleteKeydownCallback()
      editor.activeItem = null

      callback({ code: 'Delete' } as KeyboardEvent)

      expect(mockGame.scene.remove).not.toHaveBeenCalled()
    })

    it('does nothing for non-Delete keys', () => {
      const editor = new Editor()
      const callback = getDeleteKeydownCallback()

      const mockObject = new Object3D()
      editor.activeItem = mockObject

      callback({ code: 'Escape' } as KeyboardEvent)

      expect(mockGame.scene.remove).not.toHaveBeenCalled()
      expect(editor.activeItem).toBe(mockObject)
    })

    it('disposes geometry and materials of Mesh children on delete', () => {
      const editor = new Editor()
      const callback = getDeleteKeydownCallback()

      const mockGeometry = {
        dispose: vi.fn(),
      }
      const mockMaterial = {
        dispose: vi.fn(),
      }
      const mesh = new Mesh()
      mesh.geometry = mockGeometry as never
      mesh.material = mockMaterial as never
      mesh.parent = mockGame.scene as never
      editor.activeItem = mesh

      callback({ code: 'Delete' } as KeyboardEvent)

      expect(mockGeometry.dispose).toHaveBeenCalled()
      expect(mockMaterial.dispose).toHaveBeenCalled()
    })
  })

  describe('scenes', () => {
    function mockScene() {
      return {
        name: 'main',
        source: 'main',
        rebuild: vi.fn(),
        on: vi.fn(),
        serialize: vi.fn().mockReturnValue({
          version: 1,
          name: 'main',
          settings: {},
          objects: [],
        }),
        markSaved: vi.fn(),
        entryOfObject3D: vi.fn(),
        getEntries: vi.fn().mockReturnValue([]),
        remove: vi.fn(),
      }
    }

    it('keeps the running game and rebuilds the active scene for its helpers', () => {
      const scene = mockScene()
      mockGame.activeScene = scene as never

      const _editor = new Editor()

      expect(scene.rebuild).toHaveBeenCalled()
      expect(mockGame.world.destroy).not.toHaveBeenCalled()
      expect(mockGame.scene.clear).not.toHaveBeenCalled()
      expect(mockGame.openScene).not.toHaveBeenCalled()
    })

    it('opens scenes/main.json, or a demo scene when there is none, without an active scene', async () => {
      const _editor = new Editor()
      await vi.waitFor(() => expect(mockGame.loadScene).toHaveBeenCalled())

      expect(mockGame.openScene).toHaveBeenCalledWith('main')
      const [data, source] = mockGame.loadScene.mock.calls[0]
      expect(source).toBe('main')
      expect(data.objects.length).toBeGreaterThan(0)
    })

    it('posts the serialized scene to the dev server on save', async () => {
      const scene = mockScene()
      mockGame.activeScene = scene as never
      const editor = new Editor()
      const saved = vi.fn()
      editor.on('sceneSaved', saved)
      const fetchFn = vi.fn<(url: string, init: RequestInit) => Promise<unknown>>().mockResolvedValue({
        ok: true,
        json: async () => ({ file: '/project/scenes/main.json' }),
      })

      await expect(editor.saveScene(fetchFn as never)).resolves.toBe(true)

      expect(fetchFn).toHaveBeenCalledWith('/__mavonengine/scene-save', expect.objectContaining({ method: 'POST' }))
      expect(JSON.parse(String(fetchFn.mock.calls[0][1].body)) as unknown).toEqual({
        name: 'main',
        scene: scene.serialize(),
      })
      expect(scene.markSaved).toHaveBeenCalled()
      expect(saved).toHaveBeenCalledWith({ name: 'main', file: '/project/scenes/main.json' })
    })

    it('reports a failed save', async () => {
      mockGame.activeScene = mockScene() as never
      const editor = new Editor()
      const failed = vi.fn()
      editor.on('sceneSaveFailed', failed)
      const fetchFn = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        json: async () => ({ error: 'nope' }),
      })

      await expect(editor.saveScene(fetchFn as never)).resolves.toBe(false)
      expect(failed).toHaveBeenCalledWith({ name: 'main', error: 'nope' })
    })

    it('removes a scene object through the scene on Delete', () => {
      const scene = mockScene()
      scene.entryOfObject3D.mockReturnValue({
        data: { id: 'box_1' },
      })
      mockGame.activeScene = scene as never
      const editor = new Editor()
      const callback = vi.mocked(mockGame.input.on).mock.calls.filter(([event]) => event === 'keydown').at(-1)![1]

      const mesh = new Object3D()
      mesh.parent = mockGame.scene as never
      editor.activeItem = mesh
      callback({ code: 'Delete' } as KeyboardEvent)

      expect(scene.remove).toHaveBeenCalledWith('box_1')
      expect(mockGame.scene.remove).not.toHaveBeenCalled()
    })
  })

  describe('panels', () => {
    it('registers custom panels before and after boot, and removes them', () => {
      const removeEarly = Editor.registerPanel({
        id: 'early',
        title: 'Early',
        location: 'left',
        mount: vi.fn(),
      })
      const editor = new Editor()
      const removeLate = editor.addPanel({
        id: 'late',
        title: 'Late',
        location: 'bottom',
        component: () => null,
      })

      expect(getEditorPanels().map(p => p.id)).toEqual(['early', 'late'])

      removeEarly()
      editor.removePanel('late')
      expect(getEditorPanels()).toEqual([])
      removeLate()
    })

    it('rejects a panel without a component or mount', () => {
      expect(() => Editor.registerPanel({ id: 'bad', title: 'Bad', location: 'right' })).toThrow('needs a component or a mount')
    })
  })
})
