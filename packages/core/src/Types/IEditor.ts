import type { Object3D } from 'three'
import type EditorHelper from '../Editor/EditorHelper'

export type EditorPanelLocation = 'left' | 'bottom' | 'right'

/**
 * A custom panel docked in the editor, e.g. for your own dev tooling.
 * Panels sharing a location are shown as tabs next to the built-in one (Explorer, Assets, Properties).
 *
 * Give either `component`, a React component rendered with the editor's React, or `mount` to render
 * into a DOM element with anything else (Vue, plain DOM, Tweakpane…).
 */
export interface EditorPanel {
  /** Unique; adding a panel with the same id replaces it */
  id: string
  title: string
  location: EditorPanelLocation
  /** Lower comes first. Built-in panels are 0 */
  order?: number
  /** false to fill the dock edge to edge, without the panel body's padding */
  padded?: boolean
  /** A React function component. Typed loosely so core does not depend on React */
  component?(props: { editor: IEditor }): unknown
  /** Render into `container`, return a cleanup function. Called each time the panel's tab is shown */
  mount?(container: HTMLElement, editor: IEditor): void | (() => void)
}

/**
 * An overlay a game can turn on and off from the editor's toolbar, with the editor's own (helpers, physics): e.g. a
 * debug view of its own. Shown in the overlays popup under its section
 */
export interface EditorToggle {
  /** Unique; adding a toggle with the same id replaces it */
  id: string
  label: string
  /** The heading it's listed under. Toggles without one go under "Game" */
  section?: string
  /** A tooltip */
  title?: string
  /** Whether it's on now: read each time the popup is drawn */
  get(): boolean
  set(on: boolean): void
}

/**
 * Minimal interface that core code requires from an editor implementation.
 * The full Editor class (in @mavonengine/editor) must satisfy this interface.
 */
export default interface IEditor {
  update(delta: number): void
  addHelper(helper: EditorHelper): void
  removeHelper(helper: EditorHelper): void
  selectObject(obj: Object3D): void
  /** The selection is cleared: the move gizmo comes off it */
  deselect(): void
  /** What's selected, if anything */
  readonly activeItem?: Object3D | null
  addLightHelper(helper: Object3D): void
  removeLightHelper(helper: Object3D): void
  setShowHelpers(visible: boolean): void
  /** Whether the game has a physics world to show */
  readonly physicsAvailable: boolean
  readonly showPhysics: boolean
  setShowPhysics(visible: boolean): void
  /** The game's own overlay toggles, in the order they were added */
  readonly toggles: readonly EditorToggle[]
  /** Add an overlay toggle to the toolbar. Returns a function that removes it */
  addToggle(toggle: EditorToggle): () => void
  /** `T` is what the listener expects `event` to carry: nothing checks it */
  on<T = unknown>(event: string, callback: (event: T) => void): void
  off<T = unknown>(event: string, callback: (event: T) => void): void
  trigger(name: string, event?: unknown): void
  availableAssetCategories: string[]
  activeAssetCategory: 'Object' | '_texture' | 'CubeTexture' | 'AudioBuffer' | 'Font'
  setActiveAssetCategory(value: 'Object' | '_texture' | 'CubeTexture' | 'AudioBuffer' | 'Font'): void
  /** Dock a custom panel. Returns a function that removes it */
  addPanel(panel: EditorPanel): () => void
  removePanel(id: string): void
  /** Save the active scene to its file through the dev server */
  saveScene(): Promise<boolean>
}
