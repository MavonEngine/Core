import type { CSSProperties } from 'react'
import { createElement } from 'react'

type Shape = ['path' | 'circle' | 'rect', Record<string, string | number>]

function path(d: string): Shape {
  return [
    'path',
    { d },
  ]
}
function circle(cx: number, cy: number, r: number): Shape {
  return [
    'circle',
    { cx, cy, r },
  ]
}
function rect(x: number, y: number, width: number, height: number, rx: number): Shape {
  return [
    'rect',
    { x, y, width, height, rx },
  ]
}

/** The editor's line icons, drawn on a 24px grid */
const icons = {
  layers: [
    path('M12 3 3 8l9 5 9-5-9-5Z'),
    path('m3 13 9 5 9-5'),
    path('m3 17.5 9 4.5 9-4.5'),
  ],
  scene: [
    path('M12 3 3 8v8l9 5 9-5V8z'),
    path('m3 8 9 5 9-5M12 13v8'),
  ],
  graph: [
    rect(3, 4, 6, 5, 1),
    rect(15, 15, 6, 5, 1),
    path('M9 6.5h3a2 2 0 0 1 2 2v7a2 2 0 0 0 2 2'),
  ],
  network: [
    circle(12, 5, 2),
    circle(5, 19, 2),
    circle(19, 19, 2),
    path('M12 7v5M12 12l-6 5.5M12 12l6 5.5'),
  ],
  server: [
    rect(3, 4, 18, 7, 1.5),
    rect(3, 13, 18, 7, 1.5),
    path('M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6'),
  ],
  grid: [
    rect(3, 3, 7, 7, 1),
    rect(14, 3, 7, 7, 1),
    rect(3, 14, 7, 7, 1),
    rect(14, 14, 7, 7, 1),
  ],
  plugin: [
    path('M9 2v6M15 2v6'),
    path('M6 8h12v4a6 6 0 0 1-12 0z'),
    path('M12 18v4'),
  ],
  save: [
    path('M5 3h11l3 3v15H5z'),
    path('M8 3v5h7V3'),
    path('M8 21v-7h8v7'),
  ],
  search: [
    circle(11, 11, 7),
    path('m20 20-3.5-3.5'),
  ],
  plus: [
    path('M12 5v14M5 12h14'),
  ],
  chevronDown: [
    path('m6 9 6 6 6-6'),
  ],
  chevronRight: [
    path('m9 6 6 6-6 6'),
  ],
  move: [
    path('M12 2v20M2 12h20M12 2l-3 3M12 2l3 3M12 22l-3-3M12 22l3-3M2 12l3-3M2 12l3 3M22 12l-3-3M22 12l-3 3'),
  ],
  rotate: [
    path('M20 12a8 8 0 1 1-2.3-5.7'),
    path('M20 4v5h-5'),
  ],
  scale: [
    path('M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7'),
  ],
  overlays: [
    circle(9, 12, 6),
    circle(15, 12, 6),
  ],
  eye: [
    path('M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z'),
    circle(12, 12, 3),
  ],
  eyeOff: [
    path('M3 3l18 18'),
    path('M10.6 5.1A10.8 10.8 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6A16.6 16.6 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6'),
    path('M9.9 9.9a3 3 0 0 0 4.2 4.2'),
  ],
  gamepad: [
    path('M6 11h4M8 9v4M15 12h.01M18 10h.01'),
    path('M17.32 5H6.68a4 4 0 0 0-3.98 3.59l-.9 8.06A2.12 2.12 0 0 0 3.9 19c.8 0 1.53-.45 1.89-1.17L7 15h10l1.21 2.83A2.1 2.1 0 0 0 20.1 19a2.12 2.12 0 0 0 2.1-2.35l-.9-8.06A4 4 0 0 0 17.32 5z'),
  ],
  ambientLight: [
    circle(12, 12, 4),
    path('M12 2v2M12 20v2M2 12h2M20 12h2'),
  ],
  sun: [
    circle(12, 12, 5),
    path('M12 1v3M12 20v3M1 12h3M20 12h3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1'),
  ],
  plane: [
    path('M2 16 12 20l10-4-10-4z'),
  ],
  tree: [
    path('M12 2 6 11h3l-4 7h14l-4-7h3z'),
    path('M12 18v4'),
  ],
  figure: [
    circle(12, 5, 3),
    path('M12 8v7M7 11h10M12 15l-4 7M12 15l4 7'),
  ],
  cube: [
    path('M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z'),
  ],
  folder: [
    path('M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z'),
  ],
  points: [
    circle(12, 5, 1.5),
    circle(12, 12, 1.5),
    circle(12, 19, 1.5),
  ],
  sparkle: [
    path('M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6'),
  ],
  camera: [
    path('M3 7h4l2-3h6l2 3h4v13H3z'),
    circle(12, 13, 4),
  ],
  sound: [
    path('M4 9v6h4l5 4V5L8 9z'),
    path('M16 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12'),
  ],
  dockLeft: [
    rect(3, 4, 18, 16, 2),
    path('M9 4v16'),
  ],
  dockBottom: [
    rect(3, 4, 18, 16, 2),
    path('M3 14h18'),
  ],
  dockRight: [
    rect(3, 4, 18, 16, 2),
    path('M15 4v16'),
  ],
} satisfies Record<string, Shape[]>

export type IconName = keyof typeof icons

interface Props {
  name: IconName
  size?: number
  color?: string
  strokeWidth?: number
  className?: string
  style?: CSSProperties
}

export default function Icon({ name, size = 16, color = 'currentColor', strokeWidth = 1.8, className, style }: Props) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      style={style}
    >
      {icons[name].map(([tag, attributes], i) => createElement(tag, { key: i, ...attributes }))}
    </svg>
  )
}
