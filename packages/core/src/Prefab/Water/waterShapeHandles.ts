import type Water from './Water'
import { Vector3 } from 'three'
import EditorHelper from '../../Editor/EditorHelper'
import Game from '../../Game'
import { addShapePoint, MIN_SHAPE_POINTS, removeShapePoint } from './waterShape'

/**
 * A water's outline in the editor: a handle on each of its points. Select one and drag it with the move gizmo; in its
 * properties add a point after it (halfway to the next) or take it away; Delete takes it away too. Moving the water
 * moves them with it
 */
export class ShapeHandles {
  private helpers: EditorHelper[] = []

  constructor(private readonly water: Water) {
    this.rebuild()
  }

  /** A handle for each point, anew: after points were added or taken away. `select`: the point whose handle to select */
  rebuild(select?: number): void {
    const editor = Game.instance().editor
    // The move gizmo can't stay on a handle that's going: off it, or onto the new one asked for
    const selected = this.helpers.some(h => h.mesh === editor?.activeItem)
    if (selected)
      editor?.deselect()
    this.dispose()
    if (!editor)
      return
    const water = this.water
    water.props.shape.forEach(([x, z], i) => {
      const position = new Vector3(water.position.x + x, water.position.y, water.position.z + z)
      const helper: EditorHelper = new EditorHelper(position, `${i + 1}`, {
        onMove: () => this.pointMoved(i, helper),
        properties: [
          {
            type: 'select',
            label: `point ${i + 1}`,
            options: () => [
              { value: '', label: 'Drag it, or…' },
              { value: 'add', label: 'Add a point after this one' },
              { value: 'remove', label: 'Remove this point' },
            ],
            getValue: () => '',
            setValue: (v) => {
              const added = v === 'add'
                ? addShapePoint(water.props.shape, i)
                : -1
              if (added >= 0)
                this.changed(added)
              else if (v === 'remove')
                this.remove(i)
            },
          },
        ],
      })
      // Deleting the handle (Delete) takes the point away, not the water
      helper.owner = {
        destroy: () => this.remove(i),
      }
      editor.addHelper(helper)
      this.helpers.push(helper)
    })
    const next = select === undefined
      ? undefined
      : this.helpers[Math.min(select, this.helpers.length - 1)]
    if (next)
      editor.selectObject(next.mesh)
  }

  /** The water moved: its handles move with it (its outline is relative to it) */
  moved(delta: Vector3): void {
    for (const helper of this.helpers)
      helper.mesh.position.add(delta)
  }

  dispose(): void {
    const editor = Game.instance().editor
    for (const helper of this.helpers) {
      editor?.removeHelper(helper)
      helper.dispose()
    }
    this.helpers = []
  }

  /** A handle was dragged: its point follows, on the water's plane */
  private pointMoved(index: number, helper: EditorHelper) {
    const water = this.water
    helper.mesh.position.y = water.position.y
    const point = water.props.shape[index]
    if (!point)
      return
    point[0] = helper.mesh.position.x - water.position.x
    point[1] = helper.mesh.position.z - water.position.z
    water.shapeChanged()
  }

  private remove(index: number) {
    if (!removeShapePoint(this.water.props.shape, index))
      Game.instance().logger?.warn(`A water's outline needs at least ${MIN_SHAPE_POINTS} points`)
    this.changed()
  }

  private changed(select?: number) {
    this.water.shapeChanged()
    // After the editor is done with the click or the key that got here
    queueMicrotask(() => this.rebuild(select))
  }
}
