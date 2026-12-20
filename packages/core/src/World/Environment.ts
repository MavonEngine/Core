import type { Texture } from 'three'
import { CameraHelper, DirectionalLight, DirectionalLightHelper } from 'three'
import Game from '../Game'

export default class Environment {
  sunLight: DirectionalLight

  constructor() {
    this.sunLight = new DirectionalLight('#ffffff', 1)
    this.sunLight.castShadow = true
    this.sunLight.shadow.mapSize.set(2048, 2048)
    this.sunLight.shadow.normalBias = 0.05
    // A shadow map texel is about 5 cm (100 m over 2048): with the sun low, a flat surface (a car's roof) shadowed
    // itself in bands across it (shadow acne). Pushed 5 cm (of the map's 100 m depth) off the surface, it doesn't
    this.sunLight.shadow.bias = -0.0005
    this.sunLight.position.set(0, 20, 40)

    this.sunLight.shadow.camera.left = -50
    this.sunLight.shadow.camera.right = 50
    this.sunLight.shadow.camera.top = 50
    this.sunLight.shadow.camera.bottom = -50
    this.sunLight.shadow.camera.far = 100

    this.sunLight.shadow.camera.updateProjectionMatrix() // Make sure it updates

    if (Game.instance().debug.active) {
      Game.instance().scene.add(new DirectionalLightHelper(this.sunLight))
      Game.instance().scene.add(new CameraHelper(this.sunLight.shadow.camera))
    }

    Game.instance().scene.add(this.sunLight)
  }

  public setEnvironmentMap(texture: Texture, intensity: number) {
    Game.instance().scene.environment = texture
    Game.instance().scene.environmentIntensity = intensity
  }
}
