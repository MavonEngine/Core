# @mavonengine/polyhaven

Browse [Poly Haven](https://polyhaven.com)'s CC0 textures, models and HDRIs in the editor, and pull them into your project with one click. Textures arrive as a ready material graph you can edit in the Graphs view. HDRIs light the scene.

Documentation: [Asset libraries in the MavonEngine editor](https://mavonengine.com/tooling/asset-libraries)

```bash
npx @mavonengine/cli install @mavonengine/polyhaven
```

Or install it from the editor's Plugins view.

## Using it

The editor gets a **Poly Haven** tab in the bottom dock. Pick Textures, Models or HDRIs, search by name, tag or category, choose a resolution (1k to 8k), and press **Import**.

- **Imported** shows only what the project has imported.
- **Drag a card into the viewport** to use it there. A model is placed on the ground where you drop it. A texture's material graph goes on the primitive you drop it on (a plane, box, sphere…). An HDRI becomes the scene's environment. All of these go into the open scene, so saving the scene keeps them. An asset that isn't imported yet is imported first, at the selected resolution.
- **Double-click a card** to open a preview window. A model is shown as it is. An HDRI is shown around a mirror ball and a matte one, lit by nothing else. A texture's material is shown on a sphere, cube or plane, finely subdivided, with a **Displacement** slider that changes only the preview. It is lit by a room's reflections, so metals and normal maps look like they do in Poly Haven's renders. Drag to orbit, scroll to zoom, right-drag to pan. Previewing an asset that isn't imported yet imports it first.

- **A texture** downloads its base color, OpenGL normal map, ARM map (AO, roughness, metalness) and height map into the project's `.mavonengine/` (see [Files and the release](#files-and-the-release)). Each map becomes a texture resource named `polyhaven_<id>_diff`, `polyhaven_<id>_nor`, `polyhaven_<id>_arm` and `polyhaven_<id>_disp`, so any **Texture** node can pick it. The plugin also writes the material graph `graphs/polyhaven_<id>.graph.json`:

  ```
  UV × tiling ─┬─ Texture (diff) ── rgb ──────────────────────── Base Color
               ├─ Texture (arm)  ── Split ┬─ x ───────────────── Ambient Occlusion
               │                          ├─ y ───────────────── Roughness
               │                          └─ z ───────────────── Metalness
               ├─ Texture (nor)  ── rgb ── Normal Map ── normal ─ Normal
               └─ Texture (disp) ── Split ── x × displacement
                                              × Local Normal ──── Position Offset
  ```

  To use it, pick `polyhaven_<id>` as a primitive's material graph. Change the `tiling` parameter to repeat the texture.

  The `displacement` parameter is how far, in the mesh's units, a white pixel of the height map moves the surface out. It starts at 0, which leaves the surface flat. Displacement moves vertices, so it only shows on a mesh with enough of them: raise the primitive's segments (a plane at 1×1 has four). A box's faces pull apart at its edges, so use it on planes and spheres. Poly Haven doesn't publish the height the map stands for, so pick what looks right; a few centimetres is usual. Importing a texture again replaces its files but keeps the graph if you already edited it.
- **A model** downloads its glTF, `.bin` and textures into the project's `.mavonengine/`. It loads as the resource `polyhaven_<id>`.
- **An HDRI** downloads its `.hdr` into the project's `.mavonengine/`. It loads as the `hdrTexture` resource `polyhaven_<id>`. Dropping it on the viewport makes it the scene's environment, or you can pick it under **environment** in the Scene panel's Settings. The environment lights the scene and can show behind it, with intensity, rotation, tilt and blur. An HDRI casts no shadows by itself: turn on **sun from map** and the world's sun light shines from the HDRI's sun, with its color and brightness, so it casts them. HDRIs are big: a 1k one is enough for lighting, 4k or more to look good as the background.

Imports load into the open editor right away, without a reload. They are recorded under `imported` in the plugin's options in `mavonengine.json`, so the game loads them on every start.

## AI assistants

While the dev server runs, `mavonengine mcp` offers three tools to an assistant like Claude:

| Tool | What it does |
| --- | --- |
| `polyhaven_search` | Searches textures, models or HDRIs by words and category. Read-only |
| `polyhaven_import` | Imports one at a resolution, like the Import button. The open editor loads it without a reload |
| `polyhaven_imported` | Lists the project's imports with the resources and material graphs they load as. Read-only |

The import tool doesn't place anything in a scene. The assistant does that with the scene tools, using the resource or graph names the import returns.

## Files and the release

The downloaded files stay out of your git. An import writes them to `.mavonengine/plugins/@mavonengine/polyhaven/files/<id>/`, which isn't committed, and the dev server serves them from there at `/plugins/@mavonengine/polyhaven/<id>/…`. What you commit is small: the import list in `mavonengine.json`, the material graphs in `graphs/`, and the scenes that use them.

### Working in a team

Someone who pulls your commit, or clones the project, gets the import list but not the files. The dev server fetches them: when it starts, and when a pull changes `mavonengine.json` while it runs, it downloads every import this machine has no files of, at the resolution it was imported at, and logs each one. The open game then loads them, or reloads if it was still waiting for them. This needs internet access, and big imports take a while. Nothing is written to `mavonengine.json`, so it leaves no changes to commit.

An import that can't be fetched, for example without a connection, is warned about once in the dev server's log. Restart the dev server to try again, or import it again from the Poly Haven panel.

When you build the client, the plugin ships only the imports your scenes use. That covers a model placed in a scene, an HDRI set as a scene's environment, and a texture whose material graph is on a primitive. Imports that are missing from `.mavonengine`, for example on a fresh clone or in CI, are downloaded again at the resolution they were imported at, so building needs internet access the first time. Imports no scene uses are left out of the release, and the game skips them. A resource you only load from your own code, by name, isn't seen as used.

Imports made before this version were copied into `client/public/polyhaven/` and are shipped from there as before. Import them again to move them to `.mavonengine`, then delete `client/public/polyhaven/`.

### Caching builds

A build downloads only the files `.mavonengine/plugins/` doesn't have yet. Keep that directory between builds and it downloads nothing new. Keep it out of your build context, though: it can be large, and the build gets it from the cache instead.

- **Docker:** use a BuildKit cache mount on the build step, and add `.mavonengine` to `.dockerignore`:

  ```dockerfile
  RUN --mount=type=cache,target=/app/.mavonengine \
      npm run build
  ```

  The cache stays on the build machine. The files end up in the build output, so the image doesn't need the cache. A plain layer cache isn't enough, because any change to your sources reruns the build step without it.
- **CI:** cache `.mavonengine/plugins`, keyed on `mavonengine.json` (it holds the import lists), with an older key as the fallback. On GitHub Actions:

  ```yaml
  - uses: actions/cache@v4
    with:
      path: .mavonengine/plugins
      key: mavonengine-${{ hashFiles('mavonengine.json') }}
      restore-keys: mavonengine-
  ```

The base color is set to sRGB and every map is set to repeat. Three's texture loader leaves both off.

### The Normal Map node

The normal map goes through the engine's built-in **Normal Map** node (category Texture, `texture.normalMap` in graph files). It turns a tangent-space normal map into the surface normal that the Material Output's **Normal** input expects, with a **Strength** input.

## Caching

The browser never talks to Poly Haven. The plugin's dev entry fetches everything and keeps it in `.mavonengine/plugins/@mavonengine/polyhaven/`, which is not committed:

| What | Where | Kept |
| --- | --- | --- |
| Asset lists, file lists | `api/` | A day, then refreshed. Used however old when Poly Haven can't be reached |
| Thumbnails | `thumbs/<id>.png` | Until you delete them |
| Downloads | `downloads/<id>/<resolution>/` | Until you delete them: importing again or at another resolution reuses them |
| Imported files | `files/<id>/` | What the game loads: hard links to the downloads, so they take no extra space. Downloaded again by the dev server and the release build when missing |

Delete the directory to start over. The next build downloads again what the scenes use.

## Poly Haven's terms

The assets are [CC0](https://polyhaven.com/license): you can use them for anything, commercial work included, without credit. The [API terms](https://github.com/Poly-Haven/Public-API/blob/master/ToS.md) ask a tool built on the live API to say where the assets come from, and to send a User-Agent naming the software. The panel shows "Assets from Poly Haven, CC0. Powered by Poly Haven", and every request sends `MavonEngine-PolyHaven/<version>`. Files only download from `dl.polyhaven.org`.

