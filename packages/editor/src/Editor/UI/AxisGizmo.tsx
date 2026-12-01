import { useEffect, useRef } from 'react'
import { Quaternion, Vector3 } from 'three'
import styles from './CanvasPanel.module.css'

const AXES = [
  {
    name: 'X',
    color: 'var(--axis-x)',
    direction: new Vector3(1, 0, 0),
  },
  {
    name: 'Y',
    color: 'var(--axis-y)',
    direction: new Vector3(0, 1, 0),
  },
  {
    name: 'Z',
    color: 'var(--axis-z)',
    direction: new Vector3(0, 0, 1),
  },
]
const CENTER = 32
const LENGTH = 21

/**
 * Which way the world's axes point from the editor camera, in the viewport's corner. Only reads the camera: it follows
 * the view, it doesn't move it
 */
export default function AxisGizmo() {
  const groups = useRef<(SVGGElement | null)[]>([])
  const lines = useRef<(SVGLineElement | null)[]>([])
  const dots = useRef<(SVGCircleElement | null)[]>([])

  useEffect(() => {
    const inverse = new Quaternion()
    const v = new Vector3()
    let last = ''
    let frame = requestAnimationFrame(function update() {
      frame = requestAnimationFrame(update)
      const camera = window.Game?.camera?.instance
      if (!camera)
        return
      camera.getWorldQuaternion(inverse).invert()
      const key = inverse.toArray().map(n => n.toFixed(3)).join()
      if (key === last)
        return
      last = key

      const depths = AXES.map((axis, i) => {
        v.copy(axis.direction).applyQuaternion(inverse)
        const x = CENTER + v.x * LENGTH
        const y = CENTER - v.y * LENGTH
        lines.current[i]?.setAttribute('x2', x.toFixed(2))
        lines.current[i]?.setAttribute('y2', y.toFixed(2))
        dots.current[i]?.setAttribute('cx', x.toFixed(2))
        dots.current[i]?.setAttribute('cy', y.toFixed(2))
        return { i, z: v.z }
      })
      // The axis pointing at the camera is drawn last, on top
      const parent = groups.current[0]?.parentNode
      depths.sort((a, b) => a.z - b.z).forEach(({ i }) => {
        const group = groups.current[i]
        if (parent && group)
          parent.appendChild(group)
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  return (
    <svg className={styles.axisGizmo} role="img" aria-label="Axis orientation" width="64" height="64" viewBox="0 0 64 64">
      <circle cx={CENTER} cy={CENTER} r="30" className={styles.axisBackground} />
      {AXES.map((axis, i) => (
        <g
          key={axis.name}
          ref={(el) => {
            groups.current[i] = el
          }}
        >
          <line
            ref={(el) => {
              lines.current[i] = el
            }}
            x1={CENTER}
            y1={CENTER}
            x2={CENTER}
            y2={CENTER}
            stroke={axis.color}
            strokeWidth="2"
          />
          <circle
            ref={(el) => {
              dots.current[i] = el
            }}
            cx={CENTER}
            cy={CENTER}
            r="5"
            fill={axis.color}
          >
            <title>{axis.name}</title>
          </circle>
        </g>
      ))}
    </svg>
  )
}
