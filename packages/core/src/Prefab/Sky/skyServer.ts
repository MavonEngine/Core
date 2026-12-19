import type { Data, ServerChannel } from '@geckos.io/server'
import type Server from '../../Networking/Server/Server'
import type { SceneObjectData } from '../../Scene/types'
import type { ClockSettings, CloudLayer, WindSettings } from './skyState'
import { registerSceneObject } from '../../Scene/SceneObjectRegistry'
import GameObject from '../../World/GameObject'
import { readProps } from './props'
import { registerSkyNodes } from './skyNodes'
import { SKY_STATE_REQUEST } from './skyProtocol'
import { CLOCK_DEFAULTS, CLOUD_LAYER_DEFAULTS, SKY_STATE_EVENT, skyPrefabType, skyState, WIND_DEFAULTS } from './skyState'

/*
 * The sky on the server: the Sun's, the Wind's and the Clouds' state (skyState), advanced every tick and sent to the
 * clients, which then follow it. The Sky and the Atmosphere only draw, and have nothing here.
 */

/** Sent again this often (s), so clients that drifted (a paused tab) come back in line */
const RESEND_EVERY = 10

type Part = 'clock' | 'wind' | 'clouds'

/** A Sun, a Wind or Clouds on the server: its settings in skyState while it's in the scene */
class SkyStateObject extends GameObject {
  constructor(private readonly part: Part, settings: ClockSettings | WindSettings | CloudLayer) {
    super()
    if (part === 'clock')
      skyState.useClock(settings as ClockSettings)
    else if (part === 'wind')
      skyState.useWind(settings as WindSettings)
    else
      skyState.useClouds(settings as CloudLayer)
  }

  update(_delta: number): void {}

  override destroy(): void {
    if (this.part === 'clock')
      skyState.useClock(undefined)
    else if (this.part === 'wind')
      skyState.useWind(undefined)
    else
      skyState.useClouds(undefined)
    super.destroy()
  }
}

const PARTS: { name: string, part: Part, create(props?: Record<string, unknown>): ClockSettings | WindSettings | CloudLayer }[] = [
  {
    name: 'Sun',
    part: 'clock',
    create: props => readProps(CLOCK_DEFAULTS, props),
  },
  {
    name: 'Wind',
    part: 'wind',
    create: props => readProps(WIND_DEFAULTS, props),
  },
  {
    name: 'Clouds',
    part: 'clouds',
    create: (props) => {
      const layer = readProps(CLOUD_LAYER_DEFAULTS, props)
      if (!['volumetric', 'flat', 'off'].includes(layer.mode))
        layer.mode = CLOUD_LAYER_DEFAULTS.mode
      return layer
    },
  },
]

const hasParts = () => !!(skyState.clock || skyState.wind || skyState.clouds)
const snapshot = () => skyState.snapshot() as unknown as Data

/** The sky's scene objects, nodes and syncing on `server` */
export function registerSkyServer(server: Server<GameObject>): void {
  registerSkyNodes()
  for (const { name, part, create } of PARTS) {
    registerSceneObject({
      type: skyPrefabType(name),
      label: name,
      // One of each: a second one's data stays in the scene, unbuilt
      server: (data: SceneObjectData) => skyState[part]
        ? null
        : new SkyStateObject(part, create(data.props)),
    })
  }

  let dirty = false
  let sinceSent = 0
  skyState.on('changed', () => {
    dirty = true
  })
  server.game.onUpdate((delta) => {
    if (!hasParts())
      return
    skyState.advance(delta)
    sinceSent += delta
    if (dirty || sinceSent >= RESEND_EVERY) {
      dirty = false
      sinceSent = 0
      server.broadcast(SKY_STATE_EVENT, snapshot(), { reliable: true })
    }
  })

  server.game.on('peerConnected', (channel: ServerChannel) => {
    const send = () => {
      if (hasParts())
        channel.emit(SKY_STATE_EVENT, snapshot(), { reliable: true })
    }
    channel.on(SKY_STATE_REQUEST, send)
    send()
  })
}
