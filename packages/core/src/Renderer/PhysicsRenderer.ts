import type RAPIER from '@dimforge/rapier3d-compat'
import type { Scene } from 'three'
import { BufferAttribute, BufferGeometry, LineBasicMaterial, LineSegments } from 'three'
import Game from '../Game'
import { particleContactLines } from '../Particles/System/particleContacts'

function join(a: Float32Array, b: Float32Array): Float32Array {
  if (!b.length)
    return a
  const out = new Float32Array(a.length + b.length)
  out.set(a)
  out.set(b, a.length)
  return out
}

/** Draws the physics world's colliders, and where particles hit them (see particleContacts) */
export class RapierDebugRenderer {
  mesh
  world
  enabled
  private readonly scene: Scene

  stats = {
    bodies: 0,
    colliders: 0,
    active: 0,
  }

  constructor(scene: Scene, world: RAPIER.World, enabled = false) {
    this.scene = scene
    this.world = world
    this.mesh = new LineSegments(new BufferGeometry(), new LineBasicMaterial({ color: 0xFFFFFF, vertexColors: true }))
    this.mesh.frustumCulled = false
    // Hidden until the first update gives it lines: the renderer warns about a geometry without positions
    this.mesh.visible = false
    // An overlay, not part of the scene: never picked, and kept out of the editor's scene tree
    this.mesh.raycast = () => {}
    this.mesh.userData.isEditorInternal = true
    this.enabled = enabled
    scene.add(this.mesh)

    const physicsPane = Game.instance().debug.ui?.addFolder({
      title: 'Physics',
    })

    if (physicsPane) {
      physicsPane.addBinding(this.stats, 'bodies', { label: 'Bodies', readonly: true })
      physicsPane.addBinding(this.stats, 'colliders', { label: 'Colliders', readonly: true })
      physicsPane.addBinding(this.stats, 'active', { label: 'Active', readonly: true })

      this.toggleVisible(true)
    }
  }

  toggleVisible(visible: boolean) {
    this.enabled = visible
  }

  update() {
    if (this.enabled) {
      const { vertices, colors } = this.world.debugRender()
      // And where particles hit the colliders: they aren't in the world themselves
      const hits = particleContactLines()
      this.mesh.geometry.setAttribute('position', new BufferAttribute(join(vertices, hits.vertices), 3))
      this.mesh.geometry.setAttribute('color', new BufferAttribute(join(colors, hits.colors), 4))
      this.mesh.visible = true
      // Back in the scene if it was cleared since (the editor clears it as it boots without a game running)
      if (this.mesh.parent !== this.scene)
        this.scene.add(this.mesh)

      this.stats.bodies = 0
      this.stats.active = 0

      this.stats.colliders = this.world.colliders.len()

      this.world.bodies.forEach((body) => {
        this.stats.bodies++

        if (!body.isSleeping() && body.isEnabled()) {
          this.stats.active++
        }
      })
    }
    else {
      this.mesh.visible = false
    }
  }
}
