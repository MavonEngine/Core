import { float, mod, uniform, vec3, vec4 } from 'three/tsl'
import { PointsNodeMaterial, Vector3 } from 'three/webgpu'
import Game from '../../Game'
import Emitter from '../System/Emitter'
import ParticleEffect from '../System/ParticleEffect'
import { registerParticle } from '../System/ParticlePreviewRegistry'

/** How fast the drops fall (m/s) */
const FALL_SPEED = 7

export class RainEmitter extends Emitter {
  static override preview = {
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
    /** Where the box of drops is centred sideways, in the emitter's space: the camera with `aroundCamera` */
    uCenter: uniform(new Vector3()),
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
    // Around the centre: a drop past its box's edge comes back in on the other side, so the box can follow the camera
    const center = this.uniforms.uCenter
    const x = mod(start.x.sub(center.x).add(10), 20).sub(10).add(center.x)
    const z = mod(start.z.sub(center.z).add(10), 20).sub(10).add(center.z)
    this.material.positionNode = vec3(x.add(blown.x), y, z.add(blown.z))
    this.material.sizeNode = float(2)
    this.material.colorNode = vec4(1, 1, 1, this.uniforms.uFade.mul(0.8))
  }

  override get alive(): boolean {
    return this.uniforms.uFade.value > 0
  }

  override clear(): void {
    this.uniforms.uFade.value = 0
  }

  override update(delta: number): void {
    this.uniforms.uTime.value += delta
    this.windVelocity(this.uniforms.uWind.value)
    this.cameraOffset(this.uniforms.uCenter.value)
    // In or out over a second
    const fade = this.uniforms.uFade.value + (this.emitting
      ? delta
      : -delta)
    this.uniforms.uFade.value = Math.min(1, Math.max(0, fade))
  }
}

registerParticle('Rain', {
  preview: RainEmitter.preview,
  icon: `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><path d="M16 10 Q20 6 28 8 Q30 2 38 4 Q46 2 48 10 Q56 10 56 20 Q56 28 46 28 L18 28 Q8 28 8 20 Q8 12 16 10Z" fill="#9fb4cc" opacity="0.7"/><g stroke="#6fa8ff" stroke-width="2" stroke-linecap="round"><path d="M20 34 L16 46"/><path d="M32 34 L28 50"/><path d="M44 34 L40 46"/><path d="M26 38 L22 54" opacity="0.6"/><path d="M38 38 L34 54" opacity="0.6"/></g></svg>`,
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
