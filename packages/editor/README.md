# @mavonengine/editor

The level editor for MavonEngine, the [Three.js game engine](https://mavonengine.com). It boots inside the running game instead of a separate app, so the scene stays loaded and the game stays connected to its server while you edit: other players and everything the server sends keep showing.

Documentation: [Level editor](https://mavonengine.com/core-concepts/level-editor)

Projects made with `npx @mavonengine/cli create` are already set up. To add it to another project:

```sh
npm install -D @mavonengine/editor
```

Register it before creating the game, so it is only loaded in development:

```ts
import Game from '@mavonengine/core/Game'

if (import.meta.env.DEV) {
  Game.devModeHook = () => {
    import('@mavonengine/editor').then(({ default: Editor }) => Editor.registerListener())
  }
}
```

Then press `.` (or `Insert`) in the game.

## What it does

- Edits scenes: place, move and delete objects, prefabs, primitives, lights and particle effects, and save the scene back to the project
- Material and logic graphs, in the Graphs view
- Sculpt, paint and scatter brushes for terrain
- Network panel with the server's view of each entity, Console panel with what the game logged
- Plugins view: browse and install MavonEngine plugins, which can add their own panels, brushes and prefabs

See [Writing a plugin](https://github.com/MavonEngine/Core/tree/main/packages/cli#writing-a-plugin) to extend the editor.

## License

MIT
