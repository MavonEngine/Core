import type { ReactNode } from 'react'
import styles from './SectionLabel.module.css'

/** A panel's numbered section header: `[01] // TRANSFORM` */
export default function SectionLabel({ index, title, children, className }: { index: number, title: string, children?: ReactNode, className?: string }) {
  return (
    <span className={`${styles.label} ${className ?? ''}`}>
      {`[${String(index).padStart(2, '0')}] // ${title.toUpperCase()}`}
      {children}
    </span>
  )
}
