import type { Activity } from './ActivityBar'
import { useEffect, useState } from 'react'
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels'
import ActivityBar from './ActivityBar'
import Assets from './Assets/Assets'
import BrushesPanel from './Brushes/BrushesPanel'
import CanvasPanel from './CanvasPanel'
import DockArea from './DockArea'
import DockToggles, { useDock } from './DockToggles'
import styles from './Editor.module.css'
import GraphsView from './Graphs/GraphsView'
import PanelHeader from './PanelHeader'
import PluginsPanel from './Plugins/PluginsPanel'
import PropertiesPanel from './PropertiesPanel'
import SceneExplorer from './SceneExplorer'
import ScenePanel from './ScenePanel'
import ServerPanel from './Server/ServerPanel'
import StatusBar from './StatusBar'
import TopBar from './TopBar'
import './global.css'

function Editor() {
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: 'editor-layout',
    storage: localStorage,
  })
  const [activity, setActivity] = useState<Activity>('scene')
  const left = useDock()
  const bottom = useDock()
  const right = useDock()
  // The scene's labels hang off <body>, above the editor: hidden while a view covers the scene
  useEffect(() => {
    document.body.classList.toggle('editor-full-view', activity !== 'scene')
    return () => document.body.classList.remove('editor-full-view')
  }, [activity])

  return (
    <div className={styles.root}>
      <TopBar>
        <DockToggles left={left} bottom={bottom} right={right} disabled={activity !== 'scene'} />
      </TopBar>
      <div className={styles.main}>
        <ActivityBar active={activity} onSelect={setActivity} />
        <div className={styles.workspace}>
          {/* Covers the editor rather than replacing it, so the viewport and the docks keep their state underneath */}
          {activity === 'graphs' && (
            <div className={`${styles.panel} ${styles.fullView}`}>
              <GraphsView />
            </div>
          )}
          {(activity === 'server' || activity === 'plugins') && (
            <div className={`${styles.panel} ${styles.fullView}`}>
              <div className={styles.panelContent}>
                <PanelHeader title={activity === 'server'
                  ? 'Server'
                  : 'Plugins'}
                />
                <div className={styles.panelBody}>
                  {activity === 'server'
                    ? <ServerPanel />
                    : <PluginsPanel />}
                </div>
              </div>
            </div>
          )}
          <Group defaultLayout={defaultLayout} onLayoutChanged={onLayoutChanged} orientation="horizontal" className={styles.editor}>
            <Panel id="left" panelRef={left.ref} onResize={left.onResize} collapsible minSize={140} defaultSize="268px" className={styles.panel}>
              <DockArea
                location="left"
                builtins={[
                  {
                    id: 'scene',
                    title: 'Scene',
                    element: <ScenePanel />,
                    padded: false,
                  },
                  {
                    id: 'explorer',
                    title: 'Explorer',
                    element: <SceneExplorer />,
                    padded: false,
                  },
                ]}
              />
            </Panel>
            <Separator className={styles.columnHandle} aria-label="Resize left dock" />
            <Panel id="middle">
              <div className={styles.panelContent}>
                <Group orientation="vertical" className={styles.middleGroup}>
                  <CanvasPanel />
                  <Separator className={styles.rowHandle} aria-label="Resize bottom dock" />
                  <Panel id="horizontal" panelRef={bottom.ref} onResize={bottom.onResize} collapsible minSize={100} defaultSize="240px" className={styles.panel}>
                    <DockArea
                      location="bottom"
                      builtins={[
                        {
                          id: 'assets',
                          title: 'Assets',
                          element: <Assets />,
                          padded: false,
                        },
                      ]}
                    />
                  </Panel>
                </Group>
              </div>
            </Panel>
            <Separator className={styles.columnHandle} aria-label="Resize right dock" />
            <Panel id="right" panelRef={right.ref} onResize={right.onResize} collapsible minSize={180} defaultSize="300px" className={styles.panel}>
              <DockArea
                location="right"
                builtins={[
                  {
                    id: 'properties',
                    title: 'Properties',
                    element: <PropertiesPanel />,
                    padded: false,
                  },
                  { id: 'brushes', title: 'Brushes', element: <BrushesPanel /> },
                ]}
              />
            </Panel>
          </Group>
        </div>
      </div>
      <StatusBar />
    </div>
  )
}

export default Editor
