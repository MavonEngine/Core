import { float, mod, uniform, vec3, vec4 } from 'three/tsl'
import { PointsNodeMaterial, Vector3 } from 'three/webgpu'
import Game from '../../Game'
import Emitter from '../System/Emitter'
import ParticleEffect from '../System/ParticleEffect'
import { registerParticle } from '../System/ParticlePreviewRegistry'

/** How fast the drops fall (m/s) */
const FALL_SPEED = 7

export class RainEmitter extends Emitter {
  static preview = {
    cameraPosition: [0, 5, 10] as [number, number, number],
    cameraTarget: [0, 0, 0] as [number, number, number],
    create: () => new RainEmitter(),
  }

  readonly uniforms = {
    uTime: uniform(0),
    /** 1 raining, 0 gone: the drops don't decay, so stopping fades them out */
    uFade: uniform(1),
    /** The wind (m/s) in the emitter's space, see windVelocity() */
    uWind: uniform(new Vector3()),
  }

  constructor() {
    super(Game.instance().camera.worldPosition, new PointsNodeMaterial({
      transparent: true,
      sizeAttenuation: false,
    }), 1000, 20)
    // The drops are placed around the world's origin
    this.mesh.position.set(0, 0, 0)

    for (let i = 0; i < this.maxParticles; i++) {
      const i3 = i * 3
      this.positions[i3] = (Math.random() - 0.5) * 20
      this.positions[i3 + 1] = (Math.random() - 0.5) * 20
      this.positions[i3 + 2] = (Math.random() - 0.5) * 20
    }

    // Falling, and back to the top once below the 20 unit box
    const start = this.positionNode
    const y = mod(start.y.sub(this.uniforms.uTime.mul(FALL_SPEED)).add(20), 20).sub(10)
    // Blown sideways by the wind for as long as it has been falling: slanted rain
    const falling = float(10).sub(y).div(FALL_SPEED)
    const blown = this.uniforms.uWind.mul(falling)
    this.material.positionNode = vec3(start.x.add(blown.x), y, start.z.add(blown.z))
    this.material.sizeNode = float(2)
    this.material.colorNode = vec4(1, 1, 1, this.uniforms.uFade.mul(0.8))
  }

  get alive(): boolean {
    return this.uniforms.uFade.value > 0
  }

  clear(): void {
    this.uniforms.uFade.value = 0
  }

  update(delta: number): void {
    this.uniforms.uTime.value += delta
    this.windVelocity(this.uniforms.uWind.value)
    // In or out over a second
    const fade = this.uniforms.uFade.value + (this.emitting
      ? delta
      : -delta)
    this.uniforms.uFade.value = Math.min(1, Math.max(0, fade))
  }
}

registerParticle('Rain', {
  preview: RainEmitter.preview,
  spawn: () => new Rain(),
})

export default class Rain extends ParticleEffect {
  rainEmitter: Emitter

  constructor() {
    super()

    this.rainEmitter = new RainEmitter()
    this.emitters.push(this.rainEmitter)
  }
}
