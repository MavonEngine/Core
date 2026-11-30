import type { IconName } from './Icon'
import styles from './ActivityBar.module.css'
import Icon from './Icon'

/** What the editor shows next to the activity bar: the scene editor itself, or a view that takes its place */
export type Activity = 'scene' | 'graphs' | 'server' | 'plugins'

const activities: { id: Activity, label: string, icon: IconName }[] = [
  { id: 'scene', label: 'Scene', icon: 'scene' },
  { id: 'graphs', label: 'Graphs', icon: 'graph' },
  { id: 'server', label: 'Server', icon: 'server' },
  { id: 'plugins', label: 'Plugins', icon: 'plugin' },
]

export default function ActivityBar({ active, onSelect }: { active: Activity, onSelect(activity: Activity): void }) {
  return (
    <nav className={styles.activityBar} aria-label="Workspaces">
      {activities.map(activity => (
        <button
          key={activity.id}
          aria-pressed={active === activity.id}
          aria-label={activity.label}
          title={activity.label}
          onClick={() => onSelect(activity.id)}
          className={`${styles.icon} ${active === activity.id
            ? styles.active
            : ''}`}
        >
          <Icon name={activity.icon} size={18} />
        </button>
      ))}
    </nav>
  )
}
