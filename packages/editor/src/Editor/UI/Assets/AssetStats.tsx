import type { ReactNode } from 'react'
import styles from './AssetStats.module.css'

interface Stat {
  label: string
  value: string
}

/** The stats of an asset, then `children` (e.g. a setting of it) under them */
export default ({ stats, children }: { stats: Stat[], children?: ReactNode }) => (
  <div className={styles.stats}>
    {stats.map(({ label, value }) => (
      <div key={label} className={styles.stat}>
        <span className={styles.label}>{label}</span>
        <span className={styles.value}>{value}</span>
      </div>
    ))}
    {children}
  </div>
)
