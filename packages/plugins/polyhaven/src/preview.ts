import type { CompiledMaterial } from '@mavonengine/core/Graph/Material/compileMaterialGraph'
import type { BufferGeometry, Object3D, Texture } from 'three'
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
  /**
   * A model's Auto LOD cap: the most triangles it draws however close, wherever it's used in the game. The preview
   * sets it, and shows the model at it
   */
  lod?: ModelLodSource
}

/** What the preview needs of the engine's Auto LOD (see @mavonengine/core's `loadModelLod()` and model settings) */
export interface ModelLodSource {
  /** The model's levels of detail, loaded or built (slow for a large model the first time) */
  load(entry: ImportedAsset): Promise<{
    /** The triangles of the meshes Auto LOD takes */
    triangles: number
    cuts(geometry: BufferGeometry, maxTriangles: number): { pick(maxError: number): BufferGeometry } | undefined
  }> | undefined
  /** The cap now, 0 for none */
  get(entry: ImportedAsset): number
  set(entry: ImportedAsset, maxTriangles: number): void
  /** Calls `listener` when the cap changes, anywhere. Returns a function that stops it */
  subscribe(entry: ImportedAsset, listener: () => void): () => void
}

function count(n: number): string {
  return n >= 1000
    ? `${(n / 1000).toFixed(n >= 100_000
      ? 0
      : 1)}k`
    : String(n)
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
  // Models: their Auto LOD cap, set up on demand (building a large model's levels takes a while)
  const lodSetup = element('button', { type: 'button', textContent: 'LOD', title: 'Set up Auto LOD: load or build this model\'s levels of detail, to cap its triangles' })
  lodSetup.style.width = 'auto'
  lodSetup.style.padding = '0 8px'
  const lodSlider = element('input', { type: 'range', min: '0', step: '1' })
  const lodValue = element('output')
  const lod = element('label', { title: 'Auto LOD: the most triangles this model draws however close, wherever it\'s used (Models and vegetation with Auto LOD on). It gets coarser from here with distance' }, ['Max tris', lodSlider, lodValue])
  lod.hidden = true
  const header = element('div', { className: 'ph-preview-header' }, [
    element('span', { className: 'ph-preview-title', textContent: `${entry.name} (${entry.resolution})` }),
    ...(entry.kind === 'textures'
      ? [displacement, shapeSelect]
      : []),
    ...(entry.kind === 'models' && sources.lod
      ? [lodSetup, lod]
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
  let stopLod: (() => void) | undefined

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
      const copy = shown
      lodSetup.addEventListener('click', () => {
        const source = sources.lod!
        const loading = source.load(entry)
        if (!loading)
          return
        lodSetup.disabled = true
        lodSetup.textContent = 'LOD…'
        hint.textContent = 'Building the levels of detail…'
        loading.then((levels) => {
          if (closed)
            return
          lodSetup.hidden = true
          hint.textContent = 'Drag to orbit · scroll to zoom · right-drag to pan'
          if (!levels.triangles) {
            hint.textContent = 'Too few triangles for Auto LOD: drawn as it is'
            return
          }
          // The copy's meshes share the model's geometries: the levels are made for those
          const meshes: { mesh: Mesh, geometry: BufferGeometry }[] = []
          copy.traverse((o) => {
            if (o instanceof Mesh)
              meshes.push({ mesh: o as Mesh, geometry: (o as Mesh).geometry })
          })
          const full = levels.triangles
          lodSlider.max = String(full)
          lodSlider.step = String(Math.max(1, Math.round(full / 200)))
          const show = () => {
            const cap = source.get(entry)
            lodSlider.value = String(cap || full)
            lodValue.textContent = cap
              ? count(cap)
              : 'full'
            // The finest level under the cap, as the game draws it up close
            let drawn = 0
            let total = 0
            for (const { mesh, geometry } of meshes) {
              mesh.geometry = (cap
                ? levels.cuts(geometry, cap)?.pick(0)
                : undefined) ?? geometry
              drawn += (mesh.geometry.index?.count ?? mesh.geometry.getAttribute('position').count) / 3
              total += (geometry.index?.count ?? geometry.getAttribute('position').count) / 3
            }
            // Dense scans look the same at a tenth of their triangles: the count shows it's working
            hint.textContent = `Drawing ${Math.round(drawn).toLocaleString()} of ${Math.round(total).toLocaleString()} triangles · up close, it gets coarser with distance`
          }
          show()
          lodSlider.addEventListener('input', () => {
            const v = Number(lodSlider.value)
            source.set(entry, v >= full
              ? 0
              : Math.max(1, Math.round(v)))
          })
          stopLod = source.subscribe(entry, show)
          lod.hidden = false
        }, (err: Error) => {
          lodSetup.disabled = false
          lodSetup.textContent = 'LOD'
          hint.textContent = `Could not set up Auto LOD: ${err.message}`
        })
      })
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
    stopLod?.()
    observer.disconnect()
    controls.dispose()
    void renderer.setAnimationLoop(null)
    // A model's materials and an HDRI's map are the game's; a texture's geometry and material are the preview's own
    if (shown instanceof Mesh)
      (shown as Mesh).geometry.dispose()
    compiled?.material.dispose()
    for (const item of owned)
      item.dispose()
    pmrem?.dispose()
    void renderer.dispose()
    win.remove()
  }
  close.addEventListener('click', dispose)
  return dispose
}
