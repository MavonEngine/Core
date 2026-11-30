import { useEffect, useRef } from 'react'
import { Panel } from 'react-resizable-panels'
import AxisGizmo from './AxisGizmo'
import styles from './CanvasPanel.module.css'
import CanvasToolbar from './CanvasToolbar'

export default () => {
  const canvasRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    /**
     * Move the game canvas into this panel
     */
    canvasRef.current?.appendChild(window.Game.canvas)

    const canvas = window.Game.canvas

    /**
     * https://github.com/mrdoob/three.js/pull/26973
     *
     * Cancel a drag that started on the canvas when the pointer leaves it, so the camera doesn't get stuck dragging.
     * Only that drag: react-resizable-panels ends a panel resize on any pointercancel in the document, so one sent
     * while a panel divider is dragged past the canvas dropped the divider. And not when the canvas captured the
     * pointer, which keeps getting its events outside the canvas anyway
     */
    let dragging: number | undefined
    const handlePointerDown = (e: PointerEvent) => {
      dragging = e.pointerId
    }
    const handlePointerUp = (e: PointerEvent) => {
      if (e.pointerId === dragging)
        dragging = undefined
    }
    const handlePointerLeave = (e: PointerEvent) => {
      if (e.pointerId !== dragging || canvas.hasPointerCapture(e.pointerId))
        return
      dragging = undefined
      canvas.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: e.pointerId }))
    }
    canvas.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerUp)
    canvas.addEventListener('pointerleave', handlePointerLeave)
    return () => {
      canvas.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('pointercancel', handlePointerUp)
      canvas.removeEventListener('pointerleave', handlePointerLeave)
    }
  }, [])

  /**
   * Render at the viewport's size, which the floating toolbar sits on, as the panels around it are dragged. Not the window's, which is
   * bigger and made the viewport scroll
   */
  useEffect(() => {
    if (!canvasRef.current)
      return
    window.Game.sizes.follow(canvasRef.current)
    return () => window.Game.sizes.follow()
  }, [])

  return (
    <Panel id="canvas">
      <section className={styles.wrapper} aria-label="Viewport">
        <div ref={canvasRef} className={styles.canvas} />
        <CanvasToolbar />
        <AxisGizmo />
      </section>
    </Panel>
  )
}
