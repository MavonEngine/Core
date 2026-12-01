import type { Vector3 } from 'three/webgpu'
import type { PooledParticle } from '../System/PooledEmitter'
import { NormalBlending } from 'three/webgpu'
import ParticleEffect from '../System/ParticleEffect'
import { registerParticle } from '../System/ParticlePreviewRegistry'
import PooledEmitter from '../System/PooledEmitter'

/** A ring of dust thrown out along the ground, slowing, spreading and settling */
export class DustEmitter extends PooledEmitter {
  constructor(position: Vector3) {
    super(position, {
      maxParticles: 120,
      // A puff every so often while it plays; burst it for one where something lands
      repeat: { every: 1.6, count: 24 },
      lifetime: [1, 2],
      size: [0.35, 1.6],
      color: [0xA0907A, 0x8C806E],
      opacity: 0.45,
      fadeIn: 0.08,
      gravity: 0.4,
      drag: 2.8,
      windInfluence: 1,
      blending: NormalBlending,
      hardness: 0,
    })
  }

  protected spawn(particle: PooledParticle): void {
    const angle = Math.random() * Math.PI * 2
    const out = 1.2 + Math.random() * 1.8
    particle.position.set(Math.cos(angle) * 0.2, 0.1, Math.sin(angle) * 0.2)
    particle.velocity.set(Math.cos(angle) * out, 0.3 + Math.random() * 0.6, Math.sin(angle) * out)
  }
}

const preview = {
  cameraPosition: [0, 1.6, 5] as [number, number, number],
  cameraTarget: [0, 0.3, 0] as [number, number, number],
}

registerParticle('Dust Puff', {
  preview,
  spawn: position => new DustPuff(position),
  icon: `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><g fill="#b5a58c"><circle cx="20" cy="42" r="9" opacity="0.7"/><circle cx="32" cy="38" r="11" opacity="0.85"/><circle cx="45" cy="42" r="9" opacity="0.7"/><circle cx="11" cy="47" r="5" opacity="0.5"/><circle cx="54" cy="47" r="5" opacity="0.5"/></g><path d="M6 52 H58" stroke="#8a8f98" stroke-width="2"/></svg>`,
})

/** A puff of dust where something lands, falls or skids: puffing every so often while it plays */
export default class DustPuff extends ParticleEffect {
  constructor(position: Vector3) {
    super()
    this.emitters.push(new DustEmitter(position))
  }
}
