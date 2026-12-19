import type { Object3D } from 'three'
import { engineUserData } from '@mavonengine/core/Utils/three'
import { useCallback, useEffect, useRef, useState } from 'react'
import Icon from './Icon'
import { objectIcon } from './objectIcon'
import styles from './SceneExplorer.module.css'

interface SceneItem {
  uuid: string
  name: string
  type: string
  /** Part of the scene file, so it is saved */
  inScene: boolean
  children: SceneItem[]
}

function buildTree(object: Object3D, parentInScene = false): SceneItem {
  const inScene = parentInScene || !!object.userData.sceneObjectId
  return {
    uuid: object.uuid,
    name: object.name || object.type,
    type: object.type,
    inScene,
    children: object.children
      .filter(c => !engineUserData(c).isEditorInternal && engineUserData(c).editorHelper?.mesh !== c)
      .map(c => buildTree(c, inScene)),
  }
}

interface NodeProps {
  item: SceneItem
  selectedUuid: string | null
  depth: number
  onSelect(uuid: string): void
}

function SceneNode({ item, selectedUuid, depth, onSelect }: NodeProps) {
  const [expanded, setExpanded] = useState(true)
  const hasChildren = item.children.length > 0
  const isSelected = item.uuid === selectedUuid
  const rowRef = useRef<HTMLButtonElement>(null)
  const icon = objectIcon(item.type)

  useEffect(() => {
    if (isSelected) {
      rowRef.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [isSelected])

  return (
    <li>
      <div className={styles.rowWrap} style={{ paddingLeft: `${depth * 22}px` }}>
        <button
          className={styles.expand}
          style={{
            visibility: hasChildren
              ? 'visible'
              : 'hidden',
          }}
          aria-label={expanded
            ? `Collapse ${item.name}`
            : `Expand ${item.name}`}
          aria-expanded={hasChildren
            ? expanded
            : undefined}
          tabIndex={hasChildren
            ? undefined
            : -1}
          onClick={() => setExpanded(v => !v)}
        >
          <Icon
            name={expanded
              ? 'chevronDown'
              : 'chevronRight'}
            size={10}
            strokeWidth={2.5}
          />
        </button>
        <button
          ref={rowRef}
          className={`${styles.row} ${isSelected
            ? styles.selected
            : ''}`}
          aria-current={isSelected || undefined}
          onClick={() => onSelect(item.uuid)}
        >
          <Icon name={icon.icon} size={14} color={icon.color} />
          <span
            className={`${styles.name} ${item.inScene
              ? ''
              : styles.runtime}`}
            title={item.inScene
              ? undefined
              : 'Not part of the scene, it is not saved'}
          >
            {item.name}
          </span>
          {item.type !== item.name && <span className={styles.type}>{item.type}</span>}
        </button>
      </div>
      {expanded && hasChildren && (
        <ul className={styles.list}>
          {item.children.map(child => (
            <SceneNode
              key={child.uuid}
              item={child}
              selectedUuid={selectedUuid}
              depth={depth + 1}
              onSelect={onSelect}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

export default function SceneExplorer() {
  const [items, setItems] = useState<SceneItem[]>([])
  const [selectedUuid, setSelectedUuid] = useState<string | null>(null)

  const refresh = useCallback(() => {
    const scene = window.Game?.scene
    if (!scene)
      return
    const filtered = scene.children.filter(c => !engineUserData(c).isEditorInternal && engineUserData(c).editorHelper?.mesh !== c)
    setItems(filtered.map(c => buildTree(c)))
  }, [])

  useEffect(() => {
    refresh()

    function onObjectSelected(obj: Object3D) {
      if (obj.userData.editorHelper) {
        const scene = window.Game?.scene
        const match = scene?.children.find(
          c => !c.userData.isEditorInternal && !c.userData.editorHelper && c.position.equals(obj.position),
        )
        setSelectedUuid(match?.uuid ?? null)
      }
      else {
        setSelectedUuid(obj.uuid)
      }
    }

    function onSceneChanged() {
      refresh()
    }

    function onObjectDeselected() {
      setSelectedUuid(null)
    }

    window.Game.editor?.on('objectSelected', onObjectSelected)
    window.Game.editor?.on('objectDeselected', onObjectDeselected)
    window.Game.editor?.on('sceneChanged', onSceneChanged)
    window.Game.editor?.on('assetDropped', onSceneChanged)

    return () => {
      window.Game.editor?.off('objectSelected', onObjectSelected)
      window.Game.editor?.off('objectDeselected', onObjectDeselected)
      window.Game.editor?.off('sceneChanged', onSceneChanged)
      window.Game.editor?.off('assetDropped', onSceneChanged)
    }
  }, [refresh])

  const handleSelect = useCallback((uuid: string) => {
    const scene = window.Game?.scene
    if (!scene)
      return
    let found: Object3D | null = null
    scene.traverse((obj) => {
      if (obj.uuid === uuid)
        found = obj
    })
    if (found) {
      window.Game.editor?.selectObject(found)
    }
  }, [])

  if (items.length === 0) {
    return <div className={styles.empty}>Scene is empty</div>
  }

  return (
    <ul className={`${styles.container} ${styles.list}`}>
      {items.map(item => (
        <SceneNode
          key={item.uuid}
          item={item}
          selectedUuid={selectedUuid}
          depth={0}
          onSelect={handleSelect}
        />
      ))}
    </ul>
  )
}
