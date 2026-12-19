# @mavonengine/ambientcg

Browse [ambientCG](https://ambientcg.com)'s 2000+ CC0 PBR materials and 400+ HDRIs in the editor, and pull them into your project with one click. A material arrives as a ready material graph you can edit in the Graphs view. An HDRI lights the scene.

Documentation: [Asset libraries in the MavonEngine editor](https://mavonengine.com/tooling/asset-libraries)

```bash
npx @mavonengine/cli install @mavonengine/ambientcg
```

Or install it from the editor's Plugins view.

## Using it

The editor gets an **ambientCG** tab in the bottom dock. Pick Materials or HDRIs, search by name, tag or category, pick a resolution (1K to 8K), and press **Import**.

- **Imported** shows only what the project has imported.
- **Drag a card into the viewport** to use it there. A material goes on the primitive you drop it on (a plane, box, sphere…). An HDRI becomes the scene's environment. Both go into the open scene, so saving the scene keeps them. An asset that isn't imported yet is imported first, at the selected resolution.
- **Double-click a card** to open a preview window. A material is shown on a sphere, cube or plane, with a Displacement slider. An HDRI is shown around a mirror ball and a matte one. Drag to orbit, scroll to zoom, right-drag to pan. Previewing an asset that isn't imported yet imports it first.

### Materials

An import takes the maps the material has out of ambientCG's JPG download and puts them in the project's `.mavonengine/` (see [Files and the release](#files-and-the-release)):

| Map | File | Resource |
| --- | --- | --- |
| Base color (sRGB) | `…_Color.jpg` | `ambientcg_<id>_color` |
| Normal (OpenGL) | `…_NormalGL.jpg` | `ambientcg_<id>_normal` |
| Roughness | `…_Roughness.jpg` | `ambientcg_<id>_roughness` |
| Metalness | `…_Metalness.jpg` | `ambientcg_<id>_metalness` |
| Ambient occlusion | `…_AmbientOcclusion.jpg` | `ambientcg_<id>_ao` |
| Height | `…_Displacement.jpg` | `ambientcg_<id>_displacement` |
| Opacity | `…_Opacity.jpg` | `ambientcg_<id>_opacity` |
| Emission (sRGB) | `…_Emission.jpg` | `ambientcg_<id>_emission` |

Not every material has every map: most have color, normal, roughness and height. Any **Texture** node can pick these resources. The DirectX normal map, the `.blend`, `.usdc`, `.mtlx` and `.tres` files in the download are left out.

The plugin also writes the material graph `graphs/ambientcg_<id>.graph.json`, with the maps the material has:

```
UV × tiling ─┬─ Texture (color)        ── rgb ─────────────────────────── Base Color
             ├─ Texture (roughness)    ── Split ── x ──────────────────── Roughness
             ├─ Texture (metalness)    ── Split ── x ──────────────────── Metalness
             ├─ Texture (ao)           ── Split ── x ──────────────────── Ambient Occlusion
             ├─ Texture (opacity)      ── Split ── x ──────────────────── Opacity
             ├─ Texture (emission)     ── rgb ─────────────────────────── Emissive
             ├─ Texture (normal)       ── rgb ── Normal Map ── normal ─── Normal
             └─ Texture (displacement) ── Split ── x × displacement × Local Normal ── Position Offset
```

To use it, pick `ambientcg_<id>` as a primitive's material graph. Change the `tiling` parameter to repeat the texture. `displacement` starts at 0: raise it to move the surface by the height map, on a mesh with enough segments to show it. A material with an opacity map is transparent. Importing a material again replaces its files but keeps the graph if you already edited it.

### HDRIs

An import takes the `.exr` out of ambientCG's download and puts it in the project's `.mavonengine/`. The tonemapped JPG, `.blend`, `.usdc` and `.tres` files are left out. It loads as the `hdrTexture` resource `ambientcg_<id>`. Dropping it on the viewport makes it the scene's environment, or you can pick it under **environment** in the Scene panel's Settings. The environment lights the scene and can show behind it, with intensity, rotation, tilt and blur. An HDRI casts no shadows by itself: turn on **sun from map** and the world's sun light shines from the HDRI's sun, with its color and brightness, so it casts them. A 1K HDRI is enough for lighting. Use 4K or more for it to look good as the background.

## Imports

Imports load into the open editor right away, without a reload. They are recorded under `imported` in the plugin's options in `mavonengine.json`, so the game loads them on every start.

## AI assistants

While the dev server runs, `mavonengine mcp` offers three tools to an assistant like Claude:

| Tool | What it does |
| --- | --- |
| `ambientcg_search` | Searches materials or HDRIs by words and category. Read-only |
| `ambientcg_import` | Imports one at a resolution, like the Import button. The open editor loads it without a reload |
| `ambientcg_imported` | Lists the project's imports with the resources and material graphs they load as. Read-only |

The import tool doesn't place anything in a scene. The assistant does that with the scene tools, using the resource or graph names the import returns.

## Files and the release

The downloaded files stay out of your git. An import writes them to `.mavonengine/plugins/@mavonengine/ambientcg/files/<id>/`, which isn't committed, and the dev server serves them from there at `/plugins/@mavonengine/ambientcg/<id>/…`. What you commit is small: the import list in `mavonengine.json`, the material graphs in `graphs/`, and the scenes that use them.

### Working in a team

Someone who pulls your commit, or clones the project, gets the import list but not the files. The dev server fetches them: when it starts, and when a pull changes `mavonengine.json` while it runs, it downloads every import this machine has no files of, at the resolution it was imported at, and logs each one. The open game then loads them, or reloads if it was still waiting for them. This needs internet access, and big imports take a while. Nothing is written to `mavonengine.json`, so it leaves no changes to commit.

An import that can't be fetched, for example without a connection, is warned about once in the dev server's log. Restart the dev server to try again, or import it again from the ambientCG panel.

When you build the client, the plugin ships only the imports your scenes use. That covers a material whose graph is on a primitive and an HDRI set as a scene's environment. Imports that are missing from `.mavonengine`, for example on a fresh clone or in CI, are downloaded again at the resolution they were imported at, so building needs internet access the first time. Imports no scene uses are left out of the release, and the game skips them. A resource you only load from your own code, by name, isn't seen as used.

Imports made before this version were copied into `client/public/ambientcg/` and are shipped from there as before. Import them again to move them to `.mavonengine`, then delete `client/public/ambientcg/`.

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

The color and emission maps are set to sRGB and every map is set to repeat. Three's texture loader leaves both off.

### The Normal Map node

The normal map goes through the engine's built-in **Normal Map** node (category Texture, `texture.normalMap` in graph files). It turns a tangent-space normal map into the surface normal that the Material Output's **Normal** input expects, with a **Strength** input.

## Caching

The browser never talks to ambientCG. The plugin's dev entry fetches everything and keeps it in `.mavonengine/plugins/@mavonengine/ambientcg/`, which is not committed:

| What | Where | Kept |
| --- | --- | --- |
| Asset lists, download lists | `api/` | A day, then refreshed. Used however old when ambientCG can't be reached |
| Thumbnails | `thumbs/<id>.png` | Until you delete them |
| Maps and `.exr` files | `downloads/<id>/<attribute>/` | Until you delete them: importing again or at another resolution reuses them |
| Imported files | `files/<id>/` | What the game loads: hard links to the downloads, so they take no extra space. Downloaded again by the dev server and the release build when missing |

The ZIP is unpacked as soon as it's downloaded and then deleted. Only the maps or the `.exr` are kept. Delete the directory to start over. The next build downloads again what the scenes use.

## ambientCG's terms

The assets are [CC0](https://docs.ambientcg.com/license/): you can use them for anything, commercial work included, without credit. The panel still says where they come from, and every request sends the User-Agent `MavonEngine-AmbientCG/<version>`. Files only download from `ambientcg.com` and the storage host it redirects to, `acg-download.struffelproductions.com`. Each redirect is checked.

Materials and HDRIs are offered. ambientCG's 34 3D models come as OBJ, which the engine doesn't load, and its decals and atlases aren't offered yet.
