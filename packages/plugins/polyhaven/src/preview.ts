import type { CompiledMaterial } from '@mavonengine/core/Graph/Material/compileMaterialGraph'
import type { Object3D, Texture } from 'three'
import type { ImportedAsset } from './shared'
import {
  Box3,
  BoxGeometry,
  DirectionalLight,
  Group,
  Mesh,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  SphereGeometry,
  Vector3,
} from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { MeshStandardNodeMaterial, PMREMGenerator, WebGPURenderer } from 'three/webgpu'

/*
 * A floating window with its own canvas showing an import: a model as it is, a texture's material graph on a shape, an
 * HDRI around a mirror ball and a matte one.
 * Drag to orbit, scroll to zoom, right-drag to pan. Plain DOM and its own renderer, on the game's backend.
 */

export interface PreviewSources {
  /** Whether the game renders with WebGPU, so the preview uses the same backend */
  webgpu: boolean
  /** The loaded glTF scene of a model */
  model(entry: ImportedAsset): Object3D | undefined
  /** A texture's graph compiled for the preview alone: its parameters change only the preview, which disposes it */
  material(entry: ImportedAsset): Promise<CompiledMaterial>
  /** The loaded map of an HDRI, the game's own: the preview shows it but leaves it be */
  environment(entry: ImportedAsset): Texture | undefined
}

/** Furthest the Displacement slider goes, in the shape's units (the sphere's radius is 1) */
const MAX_DISPLACEMENT = 0.1

/**
 * Segments of the shapes: enough vertices for displacement to show fine relief. The cube has six faces, so fewer each
 * (1024 would be six million vertices)
 */
const SEGMENTS = 1024
const CUBE_SEGMENTS = 512

type Shape = 'sphere' | 'cube' | 'plane'

const STYLE = `
.ph-preview { position: fixed; z-index: 1000; display: flex; flex-direction: column; width: 420px; height: 360px; min-width: 220px; min-height: 180px; resize: both; overflow: hidden; background: var(--panel); border: 1px solid var(--line-control); border-radius: var(--r-xl); box-shadow: var(--shadow-float); font-family: var(--font-ui); font-size: 12px; color: var(--text-2); }
.ph-preview-header { display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 6px 0 12px; background: var(--bg-chrome); border-bottom: 1px solid var(--line); cursor: move; user-select: none; flex-shrink: 0; }
.ph-preview-title { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-family: var(--font-mono); font-size: 11px; color: var(--text); }
.ph-preview-header button, .ph-preview-header select { height: 24px; background: var(--bg); border: 1px solid var(--line-control); border-radius: var(--r-md); color: inherit; font-family: var(--font-mono); font-size: 11px; cursor: pointer; }
.ph-preview-header button { width: 24px; padding: 0; }
.ph-preview-header button:hover, .ph-preview-header select:hover { border-color: var(--line-accent); color: var(--text); }
.ph-preview-header label { display: flex; align-items: center; gap: 6px; cursor: default; }
.ph-preview-header input[type=range] { width: 80px; cursor: pointer; accent-color: var(--accent); }
.ph-preview-header output { min-width: 3em; font-family: var(--font-mono); font-size: 11px; font-variant-numeric: tabular-nums; color: var(--text); }
.ph-preview-body { position: relative; flex: 1; min-height: 0; }
.ph-preview canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
.ph-preview-hint { position: absolute; left: 10px; bottom: 8px; font-family: var(--font-mono); font-size: 10px; color: var(--text-muted); pointer-events: none; }
`

let opened = 0

function element<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, children: (Node | string)[] = []): HTMLElementTagNameMap[K] {
  const el = Object.assign(document.createElement(tag), props)
  el.append(...children)
  return el
}

/** Move `win` by dragging `handle`, keeping it on screen */
function draggable(win: HTMLElement, handle: HTMLElement) {
  handle.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('button, select, input'))
      return
    const startX = e.clientX - win.offsetLeft
    const startY = e.clientY - win.offsetTop
    handle.setPointerCapture(e.pointerId)
    const move = (m: PointerEvent) => {
      win.style.left = `${Math.min(Math.max(0, m.clientX - startX), window.innerWidth - 60)}px`
      win.style.top = `${Math.min(Math.max(0, m.clientY - startY), window.innerHeight - 30)}px`
    }
    const up = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
  })
}

/** Point `camera` and `controls` at `object` from a little above, far enough to see all of it */
function frame(object: Object3D, camera: PerspectiveCamera, controls: OrbitControls) {
  const box = new Box3().setFromObject(object)
  const size = box.getSize(new Vector3()).length() || 1
  const center = box.getCenter(new Vector3())
  camera.near = size / 100
  camera.far = size * 100
  camera.position.copy(center).add(new Vector3(0.6, 0.45, 1).normalize().multiplyScalar(size * 1.1))
  camera.updateProjectionMatrix()
  controls.target.copy(center)
  controls.minDistance = size * 0.05
  controls.maxDistance = size * 20
  controls.update()
}

/** Open a preview window of `entry`. Returns a function that closes it */
export function openPreview(entry: ImportedAsset, sources: PreviewSources): () => void {
  const offset = (opened++ % 6) * 24
  const close = element('button', { type: 'button', textContent: '✕', title: 'Close' })
  const shapeSelect = element('select', { title: 'Shape' }, (['sphere', 'cube', 'plane'] as Shape[]).map(shape => element('option', { value: shape, textContent: shape })))
  // Shown once the material has a `displacement` parameter
  const displacementSlider = element('input', {
    type: 'range',
    min: '0',
    max: String(MAX_DISPLACEMENT),
    step: String(MAX_DISPLACEMENT / 200),
  })
  const displacementValue = element('output')
  const displacement = element('label', { title: 'How far the height map moves the surface. Only this preview' }, ['Displacement', displacementSlider, displacementValue])
  displacement.hidden = true
  const header = element('div', { className: 'ph-preview-header' }, [
    element('span', { className: 'ph-preview-title', textContent: `${entry.name} (${entry.resolution})` }),
    ...(entry.kind === 'textures'
      ? [displacement, shapeSelect]
      : []),
    close,
  ])
  const canvas = element('canvas')
  const hint = element('span', { className: 'ph-preview-hint', textContent: 'Drag to orbit · scroll to zoom · right-drag to pan' })
  const win = element('div', { className: 'ph-preview' }, [
    element('style', { textContent: STYLE }),
    header,
    element('div', { className: 'ph-preview-body' }, [canvas, hint]),
  ])
  win.style.left = `${Math.max(0, (window.innerWidth - 420) / 2 + offset)}px`
  win.style.top = `${Math.max(0, (window.innerHeight - 360) / 2 + offset)}px`
  // Keys pressed in it don't reach the editor's shortcuts
  win.addEventListener('keydown', e => e.stopPropagation())
  document.body.append(win)
  draggable(win, header)

  // Lit mostly by a room's reflections (set once the renderer is ready), like Poly Haven's HDRI renders: normal maps
  // and metals show everywhere, not only where a light catches them. One light from above for shape
  const scene = new Scene()
  const key = new DirectionalLight(0xFFFFFF, 1.5)
  key.position.set(3, 4, 5)
  scene.add(key)

  const camera = new PerspectiveCamera(40, 1, 0.01, 100)
  const controls = new OrbitControls(camera, canvas)
  controls.enableDamping = true

  const renderer = new WebGPURenderer({
    canvas,
    antialias: true,
    alpha: true,
    forceWebGL: !sources.webgpu,
  })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))

  const geometries: Record<Shape, () => BoxGeometry | SphereGeometry | PlaneGeometry> = {
    sphere: () => new SphereGeometry(1, SEGMENTS, SEGMENTS),
    cube: () => new BoxGeometry(1.5, 1.5, 1.5, CUBE_SEGMENTS, CUBE_SEGMENTS, CUBE_SEGMENTS),
    plane: () => new PlaneGeometry(2.5, 2.5, SEGMENTS, SEGMENTS).rotateX(-Math.PI / 2),
  }
  let shown: Object3D | undefined
  let compiled: CompiledMaterial | undefined
  /** The HDRI shown, which is the game's: not disposed with the preview */
  let hdri: Texture | undefined
  /** What the preview made and disposes when it closes */
  const owned: { dispose(): void }[] = []
  let closed = false

  if (entry.kind === 'hdris') {
    hdri = sources.environment(entry)
    if (hdri) {
      scene.environment = hdri
      scene.background = hdri
    }
    else {
      hint.textContent = `${entry.name} isn't loaded yet`
    }
    // Lit by the HDRI alone
    key.visible = false
    const group = new Group()
    for (const [x, metalness, roughness] of [
      [-0.7, 1, 0],
      [0.7, 0, 1],
    ] as const) {
      const geometry = new SphereGeometry(0.6, 96, 48)
      const material = new MeshStandardNodeMaterial({ metalness, roughness })
      owned.push(geometry, material)
      const ball = new Mesh(geometry, material)
      ball.position.x = x
      group.add(ball)
    }
    shown = group
    scene.add(group)
    frame(group, camera, controls)
  }
  else if (entry.kind === 'models') {
    const model = sources.model(entry)
    if (model) {
      // A copy: the resource's own scene stays as the game has it
      shown = model.clone(true)
      scene.add(shown)
      frame(shown, camera, controls)
    }
    else {
      hint.textContent = `${entry.name} isn't loaded yet`
    }
  }
  else {
    const mesh = new Mesh(geometries.sphere())
    shown = mesh
    scene.add(mesh)
    frame(mesh, camera, controls)
    sources.material(entry).then((material) => {
      if (closed) {
        material.material.dispose()
        return
      }
      compiled = material
      mesh.material = material.material
      const uniform = material.parameters.displacement
      if (uniform) {
        const show = () => displacementValue.textContent = Number(uniform.value).toFixed(3)
        displacementSlider.value = String(uniform.value)
        show()
        displacementSlider.addEventListener('input', () => {
          uniform.value = Number(displacementSlider.value)
          show()
        })
        displacement.hidden = false
      }
    }).catch((err: Error) => {
      hint.textContent = `Could not build ${entry.graph}: ${err.message}`
    })
    shapeSelect.addEventListener('change', () => {
      mesh.geometry.dispose()
      mesh.geometry = geometries[shapeSelect.value as Shape]()
      frame(mesh, camera, controls)
    })
  }

  let pmrem: PMREMGenerator | undefined
  void renderer.init().then(() => {
    if (closed)
      return
    if (!hdri) {
      pmrem = new PMREMGenerator(renderer)
      const room = new RoomEnvironment()
      const map = pmrem.fromScene(room, 0.04).texture
      owned.push(map)
      scene.environment = map
      room.dispose()
    }
    void renderer.setAnimationLoop(() => {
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

  const dispose = () => {
    if (closed)
      return
    closed = true
    observer.disconnect()
    controls.dispose()
    void renderer.setAnimationLoop(null)
    // A model's materials and an HDRI's map are the game's; a texture's geometry and material are the preview's own
    if (shown instanceof Mesh)
      shown.geometry.dispose()
    compiled?.material.dispose()
    for (const item of owned)
      item.dispose()
    pmrem?.dispose()
    renderer.dispose()
    win.remove()
  }
  close.addEventListener('click', dispose)
  return dispose
}
