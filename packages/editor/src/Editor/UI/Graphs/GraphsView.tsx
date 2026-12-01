import type { CompiledMaterial } from '@mavonengine/core/Graph/Material/compileMaterialGraph'
import type { GraphData, GraphKind, GraphParameter, GraphValue, PinType } from '@mavonengine/core/Graph/types'
import type { GraphIssue } from '@mavonengine/core/Graph/validate'
import type { Connection, NodeTypes } from '@xyflow/react'
import type { Material } from 'three'
import type { FlowEdge, FlowNode } from './graphModel'
import type { GraphEditorContext } from './GraphNode'
import Game from '@mavonengine/core/Game'
import { GraphRuntime, GraphRuntimeError } from '@mavonengine/core/Graph/Logic/GraphRuntime'
import { loadGraph, LOGIC_GRAPH_TYPE, logicGraphUsers, reloadLogicGraph, watchLogicGraph } from '@mavonengine/core/Graph/Logic/logicGraphObject'
import { MaterialGraphError, parameterValue } from '@mavonengine/core/Graph/Material/compileMaterialGraph'
import { materialGraphs, registerGraphAsSubgraph } from '@mavonengine/core/Graph/Material/MaterialGraphs'
import { canConnect, getNode, getNodes } from '@mavonengine/core/Graph/NodeRegistry'
import { registerBuiltinNodes } from '@mavonengine/core/Graph/Nodes/builtin'
import { isFunctionGraph, SubgraphError, subgraphType } from '@mavonengine/core/Graph/Nodes/subgraph'
import { GRAPH_COMMENT, GRAPH_GROUP, GRAPH_NAME_RE, parseGraphName } from '@mavonengine/core/Graph/types'
import { analyzeGraph } from '@mavonengine/core/Graph/validate'
import { usesParticleNodes } from '@mavonengine/core/Particles/particleNodes'
import { GRAPH_SAVE_PATH } from '@mavonengine/core/Plugins/types'
import { Background, Controls, ReactFlow, ReactFlowProvider, useEdgesState, useNodesState, useReactFlow } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Group, Panel, Separator } from 'react-resizable-panels'
import { Color, Texture } from 'three'
import { commentLayout, defaultLogicGraph, defaultMaterialGraph, defaultSubgraph, defaultValue, edgeId, fromFlow, graphKey, groupLayout, groupsFirst, newNodeId, PIN_COLORS, toFlow } from './graphModel'
import GraphNode, { GraphContext } from './GraphNode'
import styles from './Graphs.module.css'
import LogicPreview from './LogicPreview'
import MaterialPreview from './MaterialPreview'
import '@xyflow/react/dist/style.css'

const nodeTypes: NodeTypes = { graph: GraphNode }

const PARAMETER_TYPES: PinType[] = [
  'float',
  'vec2',
  'vec3',
  'vec4',
  'color',
]

function textureNames(): string[] {
  const items = Game.instance().resources.items as Record<string, unknown>
  return Object.entries(items).filter(([, item]) => item instanceof Texture).map(([name]) => name).sort()
}

const isTyping = (target: EventTarget | null) => target instanceof HTMLElement && /^(?:INPUT|SELECT|TEXTAREA)$/.test(target.tagName)

async function saveGraph(name: string, graph: GraphData): Promise<string | undefined> {
  try {
    const response = await fetch(GRAPH_SAVE_PATH, {
      method: 'POST',
      body: JSON.stringify({ name, graph }),
    })
    if (!response.ok)
      return ((await response.json()) as { error?: string }).error ?? `${response.status} ${response.statusText}`
    return undefined
  }
  catch (err) {
    return (err as Error).message
  }
}

/** A project graph name for a copy of `name` that isn't taken */
function copyName(name: string): string {
  const taken = new Set(materialGraphs.list.filter(graph => !graph.plugin).map(graph => graph.name))
  if (!taken.has(name))
    return name
  for (let i = 2; ; i++) {
    if (!taken.has(`${name}-${i}`))
      return `${name}-${i}`
  }
}

/** The active scene's objects, to pick entities from */
function sceneEntities(): { value: string, label: string }[] {
  return (Game.instance().activeScene?.getEntries() ?? [])
    .map(entry => ({
      value: entry.data.id,
      label: entry.data.name
        ? `${entry.data.name} (${entry.data.id})`
        : entry.data.id,
    }))
}

/** How long a node stays lit after it ran */
const ACTIVE_MS = 300

/** The nodes of the logic graph `name` that ran in the last moment, in any object running it here */
function useActiveNodes(name: string | undefined): Set<string> {
  const [active, setActive] = useState<Set<string>>(() => new Set())
  useEffect(() => {
    if (!name)
      return
    const lastRun = new Map<string, number>()
    const stop = watchLogicGraph(name, node => lastRun.set(node, performance.now()))
    // Checked a few times a second rather than on every step: a tick runs many
    const timer = setInterval(() => {
      const now = performance.now()
      const next = new Set([...lastRun].filter(([, at]) => now - at < ACTIVE_MS).map(([node]) => node))
      setActive(previous => previous.size === next.size && [...next].every(node => previous.has(node))
        ? previous
        : next)
    }, 100)
    return () => {
      stop()
      clearInterval(timer)
    }
  }, [name])
  return active
}

/** Picks a node type to add, at where the canvas was right clicked */
function NodePalette({ kind, exclude, at, onPick, onClose }: { kind: GraphKind, exclude?: string, at: { x: number, y: number }, onPick(type: string): void, onClose(): void }) {
  const [filter, setFilter] = useState('')
  const nodes = getNodes(kind)
    .filter(node => node.type !== exclude)
    .filter(node => `${node.category} ${node.label} ${node.type}`.toLowerCase().includes(filter.toLowerCase()))
  // A plugin's nodes are grouped under it
  const group = (node: { category: string, plugin?: string }) => node.plugin
    ? `${node.category} · ${node.plugin}`
    : node.category
  const categories = [
    ...new Set(nodes.map(group)),
  ]

  return (
    <div className={styles.palette} style={{ left: at.x, top: at.y }} onPointerDown={e => e.stopPropagation()}>
      <input
        autoFocus
        className={styles.paletteSearch}
        placeholder="Add node…"
        value={filter}
        onChange={e => setFilter(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape')
            onClose()
          if (e.key === 'Enter' && nodes[0])
            onPick(nodes[0].type)
        }}
      />
      <div className={styles.paletteList}>
        {categories.map(category => (
          <div key={category}>
            <div className={styles.paletteCategory}>{category}</div>
            {nodes.filter(node => group(node) === category).map(node => (
              <button key={node.type} className={styles.paletteItem} title={node.description} onClick={() => onPick(node.type)}>
                {node.label}
              </button>
            ))}
          </div>
        ))}
        {!nodes.length && <div className={styles.muted}>No node matches</div>}
      </div>
    </div>
  )
}

/** Values the material preview uses instead of the parameters' defaults. Not saved, and only the preview sees them */
interface PreviewValues {
  values: Record<string, GraphValue>
  /** Undefined goes back to the default */
  onChange(name: string, value: GraphValue | undefined): void
}

const stopKeys = (e: React.KeyboardEvent) => e.stopPropagation()

/** A color parameter's value as the #rrggbb a color input shows, and back */
function toHex(value: GraphValue): string {
  return `#${(typeof value === 'string'
    ? new Color(value)
    : new Color(...(Array.isArray(value)
        ? value
        : [1, 1, 1]) as [number, number, number])).getHexString()}`
}

function fromHex(hex: string): number[] {
  const color = new Color(hex)
  return [color.r, color.g, color.b]
}

/** The input for a parameter's preview value: a slider and a number, a color, or a number per component */
function PreviewValue({ parameter, value, onChange }: { parameter: GraphParameter, value: GraphValue | undefined, onChange(value: GraphValue | undefined): void }) {
  const current = value ?? parameter.default
  let input: React.ReactNode
  if (parameter.type === 'color') {
    input = <input type="color" value={toHex(current)} onChange={e => onChange(fromHex(e.target.value))} />
  }
  else if (parameter.type === 'float') {
    // The parameter's own range, otherwise wide enough for the default and what was typed, at least -1 to 1
    const span = Math.max(1, Math.abs(Number(parameter.default) || 0) * 4, Math.abs(Number(current) || 0) * 2)
    const min = parameter.min ?? -span
    const max = parameter.max ?? span
    const clamp = (v: number) => Math.min(max, Math.max(min, v))
    const n = clamp(Number(current) || 0)
    input = (
      <>
        <input className={styles.previewSlider} type="range" min={min} max={max} step={(max - min) / 1000} value={n} onChange={e => onChange(Number(e.target.value))} />
        <input className={styles.previewNumber} type="number" step="any" min={parameter.min} max={parameter.max} value={n} onKeyDown={stopKeys} onChange={e => e.target.value !== '' && onChange(clamp(Number(e.target.value)))} />
      </>
    )
  }
  else if (Array.isArray(current)) {
    input = current.map((component, i) => (
      <input
        // The components of a vector, by position
        key={i}
        className={styles.previewNumber}
        type="number"
        step="any"
        value={component}
        onKeyDown={stopKeys}
        onChange={e => e.target.value !== '' && onChange(current.map((c, j) => j === i
          ? Number(e.target.value)
          : c))}
      />
    ))
  }
  else {
    return null
  }

  return (
    <div className={styles.previewValue} title="In the preview only: not saved, and the scene keeps the default">
      {input}
      <button className={styles.iconButton} title="Back to the default" disabled={value === undefined} onClick={() => onChange(undefined)}>↺</button>
    </div>
  )
}

function ParameterList({ parameters, readOnly, preview, onChange }: { parameters: GraphParameter[], readOnly?: boolean, preview?: PreviewValues, onChange(parameters: GraphParameter[]): void }) {
  const [name, setName] = useState('')
  const taken = parameters.some(p => p.name === name)

  return (
    <div className={styles.section}>
      <div className={styles.sectionTitle}>Parameters</div>
      {preview && parameters.length > 0 && <div className={styles.muted}>The values change only the preview above</div>}
      {parameters.map((parameter, index) => (
        <div key={parameter.name} className={styles.parameterBlock}>
          <div className={styles.parameter}>
            <span className={styles.parameterName}>{parameter.name}</span>
            <select
              value={parameter.type}
              disabled={readOnly}
              onChange={(e) => {
                const type = e.target.value as PinType
                onChange(parameters.map((p, i) => i === index
                  ? {
                      ...p,
                      type,
                      default: defaultValue(type),
                    }
                  : p))
              }}
            >
              {PARAMETER_TYPES.map(type => <option key={type} value={type}>{type}</option>)}
            </select>
            {!readOnly && <button className={styles.iconButton} title="Remove" onClick={() => onChange(parameters.filter((_, i) => i !== index))}>×</button>}
          </div>
          {preview && <PreviewValue parameter={parameter} value={preview.values[parameter.name]} onChange={value => preview.onChange(parameter.name, value)} />}
        </div>
      ))}
      {readOnly && !parameters.length && <div className={styles.muted}>None</div>}
      {!readOnly && (
        <div className={styles.parameter}>
          <input
            className={styles.text}
            placeholder="name"
            value={name}
            onChange={e => setName(e.target.value.replace(/\W/g, ''))}
          />
          <button
            disabled={!name || taken}
            onClick={() => {
              onChange([
                ...parameters,
                { name, type: 'float', default: 0 },
              ])
              setName('')
            }}
          >
            Add
          </button>
        </div>
      )}
    </div>
  )
}

/** The graph being edited: React Flow holds its nodes and edges, every change compiles it onto the scene */
function GraphEditor({ initial, onSaved, onCopied }: { initial: GraphData, onSaved(): void, onCopied(name: string): void }) {
  // A plugin's graph: viewed, and copied into the project to change
  const plugin = parseGraphName(initial.name)?.plugin
  const readOnly = !!plugin
  const flow = useMemo(() => toFlow(initial), [initial])
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>(flow.nodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState<FlowEdge>(flow.edges)
  const [parameters, setParameters] = useState(initial.parameters)
  const [palette, setPalette] = useState<{ screen: { x: number, y: number }, flow: { x: number, y: number } }>()
  // Made the same way as `graph` below, so an untouched graph compares equal
  const [saved, setSaved] = useState(() => JSON.stringify(fromFlow(initial, flow.nodes, flow.edges, initial.parameters)))
  const [compiled, setCompiled] = useState<{ material?: Material, preview?: CompiledMaterial, issues: GraphIssue[], running?: number }>({ issues: [] })
  // The preview's own copy of the material, which its parameter values change, and those values
  const previewRef = useRef<CompiledMaterial>(undefined)
  const [previewValues, setPreviewValues] = useState<Record<string, GraphValue>>({})
  useEffect(() => () => previewRef.current?.material.dispose(), [])
  const active = useActiveNodes(initial.kind === 'logic'
    ? initial.name
    : undefined)
  const [status, setStatus] = useState<string>()
  const { screenToFlowPosition } = useReactFlow()

  /**
   * Put each of `ids` in the group its middle is over, or take it out of its group when it is over none. Its place on
   * the canvas stays: a group's nodes are placed relative to it
   */
  const regroup = useCallback((ids: Set<string>) => {
    setNodes((all) => {
      const byId = new Map(all.map(node => [node.id, node]))
      const absolute = (node: FlowNode) => {
        const parent = node.parentId
          ? byId.get(node.parentId)
          : undefined
        return { x: node.position.x + (parent?.position.x ?? 0), y: node.position.y + (parent?.position.y ?? 0) }
      }
      const size = (node: FlowNode) => ({
        width: node.measured?.width ?? node.width ?? 0,
        height: node.measured?.height ?? node.height ?? 0,
      })
      const groups = all.filter(node => node.data.type === GRAPH_GROUP)
      let changed = false
      const next = all.map((node) => {
        if (!ids.has(node.id) || node.data.type === GRAPH_GROUP)
          return node
        const at = absolute(node)
        const { width, height } = size(node)
        const middle = { x: at.x + width / 2, y: at.y + height / 2 }
        const group = groups.find((candidate) => {
          const box = size(candidate)
          return middle.x >= candidate.position.x && middle.x <= candidate.position.x + box.width
            && middle.y >= candidate.position.y && middle.y <= candidate.position.y + box.height
        })
        if (group?.id === node.parentId)
          return node
        changed = true
        const { parentId: _, ...loose } = node
        return group
          ? {
              ...loose,
              parentId: group.id,
              position: { x: at.x - group.position.x, y: at.y - group.position.y },
            }
          : { ...loose, position: at }
      })
      return changed
        ? groupsFirst(next)
        : all
    })
  }, [setNodes])
  const wrapper = useRef<HTMLDivElement>(null)
  // The node list opens where the canvas was clicked, measured from the canvas (under the preview for a material)
  const canvasRef = useRef<HTMLDivElement>(null)

  const graph = useMemo(() => fromFlow(initial, nodes, edges, parameters), [initial, nodes, edges, parameters])
  const key = graphKey(graph)
  const dirty = JSON.stringify(graph) !== saved

  // Only what changes the material compiles it again, not moving nodes around
  const analysis = useMemo(() => analyzeGraph(graph), [key])
  // Opening a graph changes nothing: only edits restart it in the scene
  const [openedKey] = useState(key)
  const isFunction = isFunctionGraph(graph)
  useEffect(() => {
    try {
      if (isFunctionGraph(graph)) {
        // A subgraph: registered again, so graphs using it get its new ports and insides
        registerGraphAsSubgraph(graph.name, graph)
        setCompiled({ issues: [] })
      }
      else if (graph.kind === 'logic') {
        // eslint-disable-next-line no-new -- built to check it, also when nothing runs it
        new GraphRuntime(graph)
        // Also runs it, from the start, in the scene's logic graph objects using it
        setCompiled({
          issues: [],
          running: key === openedKey
            ? logicGraphUsers(graph.name)
            : reloadLogicGraph(graph.name, graph),
        })
      }
      else {
        // Also puts it on the scene's meshes that use this graph
        const material = materialGraphs.set(graph.name, graph).material
        // And a copy for the preview, whose parameters it changes without changing the scene
        const preview = materialGraphs.compile(graph)
        previewRef.current?.material.dispose()
        previewRef.current = preview
        setCompiled({ material, preview, issues: [] })
      }
    }
    catch (err) {
      setCompiled(previous => ({
        // The last material that compiled stays on the preview
        ...previous,
        issues: err instanceof MaterialGraphError || err instanceof GraphRuntimeError || err instanceof SubgraphError
          ? err.issues
          : [
              { message: (err as Error).message },
            ],
      }))
    }
  }, [key])
  const { material, issues, running } = compiled

  // The preview values onto the preview's copy, the defaults where there are none. Uniforms: nothing compiles again
  useEffect(() => {
    if (!compiled.preview)
      return
    for (const parameter of parameters) {
      const uniform = compiled.preview.parameters[parameter.name]
      if (uniform)
        uniform.value = parameterValue(parameter, previewValues[parameter.name] ?? parameter.default)
    }
  }, [compiled.preview, previewValues, parameters])

  // Exec edges white and thick, value edges in their type's color
  const styledEdges = useMemo(() => edges.map((edge) => {
    const type = analysis.outputTypes.get(edge.source)?.[edge.sourceHandle ?? '']
      ?? (getNode(nodes.find(node => node.id === edge.source)?.data.type ?? '')?.outputs[edge.sourceHandle ?? '']?.type === 'exec'
        ? 'exec'
        : undefined)
    return {
      ...edge,
      style: {
        stroke: PIN_COLORS[type ?? 'number'],
        strokeWidth: type === 'exec'
          ? 3
          : 2,
      },
      animated: type === 'exec' && (active.has(edge.source) || active.has(edge.target)),
    }
  }), [edges, analysis, nodes, active])

  const place = () => {
    const scene = Game.instance().activeScene
    if (!scene) {
      setStatus('No scene to place it in')
      return
    }
    const entry = scene.create(LOGIC_GRAPH_TYPE, {
      transform: {
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
      props: { graph: graph.name },
    })
    setStatus(entry
      ? `Placed as ${entry.data.id}: pick what it acts on in its properties`
      : 'Could not place it')
  }

  const setValue = useCallback((id: string, port: string, value: GraphValue) => {
    if (readOnly)
      return
    setNodes(all => all.map(node => node.id === id
      ? {
          ...node,
          data: {
            ...node.data,
            values: { ...node.data.values, [port]: value },
          },
        }
      : node))
  }, [setNodes, readOnly])

  const copy = async () => {
    const name = copyName(parseGraphName(graph.name)?.name ?? 'graph')
    const error = await saveGraph(name, { ...graph, name })
    if (error) {
      setStatus(`Not copied: ${error}`)
      return
    }
    onCopied(name)
  }

  const context = useMemo<GraphEditorContext>(() => ({
    analysis,
    parameters,
    textures: textureNames(),
    entities: sceneEntities(),
    active,
    setValue,
  }), [analysis, parameters, setValue, active])

  const onConnect = useCallback((connection: Connection) => {
    const edge = {
      from: { node: connection.source, port: connection.sourceHandle ?? '' },
      to: { node: connection.target, port: connection.targetHandle ?? '' },
    }
    // An input takes one edge: a new one replaces it
    setEdges(all => [
      ...all.filter(e => !(e.target === edge.to.node && e.targetHandle === edge.to.port)),
      {
        id: edgeId(edge),
        source: edge.from.node,
        sourceHandle: edge.from.port,
        target: edge.to.node,
        targetHandle: edge.to.port,
      },
    ])
  }, [setEdges])

  const isValidConnection = useCallback((connection: Connection | FlowEdge) => {
    if (connection.source === connection.target)
      return false
    const target = nodes.find(node => node.id === connection.target)
    const spec = target && getNode(target.data.type)?.inputs[connection.targetHandle ?? '']
    const from = analysis.outputTypes.get(connection.source)?.[connection.sourceHandle ?? '']
    return !!spec && (!from || canConnect(from, spec.type))
  }, [nodes, analysis])

  const addNode = (type: string) => {
    if (!palette)
      return
    const id = newNodeId(type, nodes.map(node => node.id))
    setNodes(all => [
      ...all,
      {
        id,
        type: 'graph',
        position: palette.flow,
        data: { type, values: {} },
        ...(type === GRAPH_COMMENT && commentLayout({})),
        ...(type === GRAPH_GROUP && groupLayout({})),
      },
    ])
    // Added over a group: it goes in it
    regroup(new Set([id]))
    setPalette(undefined)
  }

  const save = async () => {
    if (readOnly)
      return
    setStatus('Saving…')
    const error = await saveGraph(graph.name, graph)
    if (error) {
      setStatus(`Not saved: ${error}`)
      return
    }
    setSaved(JSON.stringify(graph))
    setStatus('Saved')
    onSaved()
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    // The scene editor listens on the window: Delete would delete its selected object, Ctrl+S save the scene
    e.stopPropagation()
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyS') {
      e.preventDefault()
      void save()
      return
    }
    if (isTyping(e.target) || readOnly)
      return
    if (e.key === 'Delete' || e.key === 'Backspace') {
      const removed = new Set(nodes.filter(node => node.selected).map(node => node.id))
      // A deleted group's nodes stay where they are, out of it
      setNodes((all) => {
        const byId = new Map(all.map(node => [node.id, node]))
        return all.filter(node => !removed.has(node.id)).map((node) => {
          const group = node.parentId && removed.has(node.parentId)
            ? byId.get(node.parentId)
            : undefined
          if (!group)
            return node
          const { parentId: _, ...loose } = node
          return {
            ...loose,
            position: { x: node.position.x + group.position.x, y: node.position.y + group.position.y },
          }
        })
      })
      setEdges(all => all.filter(edge => !edge.selected && !removed.has(edge.source) && !removed.has(edge.target)))
    }
  }

  return (
    <GraphContext.Provider value={context}>
      <div
        className={styles.editor}
        tabIndex={-1}
        ref={wrapper}
        onKeyDown={onKeyDown}
        onPointerDown={(e) => {
          if (!isTyping(e.target))
            wrapper.current?.focus()
        }}
      >
        {(() => {
          const canvas = (
            <div className={styles.canvas} ref={canvasRef}>
              <ReactFlow
                nodes={nodes}
                edges={styledEdges}
                nodeTypes={nodeTypes}
                onNodesChange={onNodesChange}
                onNodeDragStop={(_, __, dragged) => regroup(new Set(dragged.map(node => node.id)))}
                onEdgesChange={onEdgesChange}
                onConnect={onConnect}
                isValidConnection={isValidConnection}
                nodesConnectable={!readOnly}
                edgesReconnectable={!readOnly}
                deleteKeyCode={null}
                className="dark"
                fitView
                fitViewOptions={{ maxZoom: 1 }}
                onPaneClick={() => setPalette(undefined)}
                onPaneContextMenu={(e) => {
                  e.preventDefault()
                  if (readOnly)
                    return
                  const bounds = canvasRef.current!.getBoundingClientRect()
                  setPalette({
                    screen: { x: e.clientX - bounds.left, y: e.clientY - bounds.top },
                    flow: screenToFlowPosition({ x: e.clientX, y: e.clientY }),
                  })
                }}
                defaultEdgeOptions={{
                  style: { stroke: PIN_COLORS.number, strokeWidth: 2 },
                }}
              >
                <Background gap={20} />
                <Controls showInteractive={false} />
              </ReactFlow>
              {palette && <NodePalette kind={graph.kind} exclude={subgraphType(graph.name)} at={palette.screen} onPick={addNode} onClose={() => setPalette(undefined)} />}
              <div className={styles.hint}>
                {readOnly
                  ? `From the plugin ${plugin}: copy it into the project to change it`
                  : 'Right click to add a node · Delete removes the selection'}
              </div>
            </div>
          )
          // A logic graph with particle nodes: it runs by itself over the top half, the nodes under it
          if (graph.kind === 'logic' && !isFunction && usesParticleNodes(graph)) {
            return (
              <Group orientation="vertical" className={styles.split}>
                <Panel id="preview" defaultSize="40%" minSize="15%">
                  <LogicPreview graph={graph} version={key} broken={issues.length > 0} />
                </Panel>
                <Separator className={styles.splitHandle} />
                <Panel id="nodes" minSize="20%">
                  {canvas}
                </Panel>
              </Group>
            )
          }
          // A material: its preview over the top half, the nodes under it
          return graph.kind === 'material' && !isFunction
            ? (
                <Group orientation="vertical" className={styles.split}>
                  <Panel id="preview" defaultSize="50%" minSize="15%">
                    <MaterialPreview material={compiled.preview?.material ?? material} fill />
                  </Panel>
                  <Separator className={styles.splitHandle} />
                  <Panel id="nodes" minSize="20%">
                    {canvas}
                  </Panel>
                </Group>
              )
            : canvas
        })()}

        <div className={styles.side}>
          <div className={styles.section}>
            <div className={styles.toolbar}>
              <strong>{graph.name}</strong>
              {readOnly
                ? <button onClick={() => void copy()}>Copy to project</button>
                : <button disabled={!dirty} onClick={() => void save()}>{dirty ? 'Save' : 'Saved'}</button>}
            </div>
            {status && <div className={styles.muted}>{status}</div>}
          </div>
          {isFunction && (
            <div className={styles.section}>
              <div className={styles.sectionTitle}>Subgraph</div>
              <div className={styles.muted}>
                {`A node named ${parseGraphName(graph.name)?.name ?? graph.name} in other ${graph.kind} graphs, under Subgraphs. Graph Inputs are its inputs, Graph Outputs its outputs`}
              </div>
              <div>
                In:
                {' '}
                {graph.nodes.filter(node => node.type === 'graph.input').map(node => String(node.values?.name ?? 'in')).join(', ') || 'none'}
              </div>
              <div>
                Out:
                {' '}
                {graph.nodes.filter(node => node.type === 'graph.output').map(node => String(node.values?.name ?? 'out')).join(', ')}
              </div>
            </div>
          )}
          {graph.kind === 'logic' && !isFunction && (
            <div className={styles.section}>
              <div className={styles.sectionTitle}>In the scene</div>
              <div className={styles.muted}>
                {running
                  ? `Running in ${running} object${running === 1
                    ? ''
                    : 's'} here, restarted on every change. Steps light up as they run`
                  : 'Not running here. Place it in the scene, or set a Logic Graph object to it'}
              </div>
              <button onClick={place}>Place in scene</button>
            </div>
          )}
          <ParameterList
            parameters={parameters}
            readOnly={readOnly}
            preview={graph.kind === 'material' && !isFunction
              ? {
                  values: previewValues,
                  onChange: (name, value) => setPreviewValues(({ [name]: _, ...rest }) => value === undefined
                    ? rest
                    : { ...rest, [name]: value }),
                }
              : undefined}
            onChange={setParameters}
          />
          {issues.length > 0 && (
            <div className={styles.section}>
              <div className={styles.sectionTitle}>Problems</div>
              {issues.map(issue => (
                <div key={`${issue.node}${issue.message}`} className={styles.issue}>
                  {issue.node && (
                    <strong>
                      {issue.node}
                      :
                      {' '}
                    </strong>
                  )}
                  {issue.message}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </GraphContext.Provider>
  )
}

/** What New makes */
type NewKind = 'material' | 'logic' | 'material-subgraph' | 'logic-subgraph'

const KINDS: { kind: GraphKind, title: string, empty: string }[] = [
  { kind: 'material', title: 'Material graphs', empty: 'No material graphs yet' },
  { kind: 'logic', title: 'Logic graphs', empty: 'No logic graphs yet' },
]

/**
 * The project's graphs: pick or create one on the left, edit it in the node canvas. A material graph shows on the
 * preview sphere and on every mesh using it as it changes, a logic graph restarts in every object running it, with
 * its steps lit up as they run.
 */
export default function GraphsView() {
  registerBuiltinNodes()
  const list = useSyncExternalStore(useCallback(listener => materialGraphs.subscribe(listener), []), () => materialGraphs.list)
  const [selected, setSelected] = useState<{ name: string, kind: GraphKind }>()
  const [loaded, setLoaded] = useState<GraphData>()
  const [error, setError] = useState<string>()
  const [newName, setNewName] = useState('')
  const [newKind, setNewKind] = useState<NewKind>('material')

  useEffect(() => {
    void materialGraphs.refreshList()
  }, [])

  useEffect(() => {
    setLoaded(undefined)
    setError(undefined)
    if (!selected)
      return
    let live = true
    const load = selected.kind === 'material'
      ? materialGraphs.graph(selected.name)
      : loadGraph(selected.name)
    load.then(
      graph => live && setLoaded(graph),
      (err: Error) => live && setError(err.message),
    )
    return () => {
      live = false
    }
  }, [selected])

  const create = async () => {
    const name = newName
    const kind: GraphKind = newKind.startsWith('logic')
      ? 'logic'
      : 'material'
    const graph = newKind === 'material'
      ? defaultMaterialGraph(name)
      : newKind === 'logic'
        ? defaultLogicGraph(name)
        : defaultSubgraph(name, kind)
    const error = await saveGraph(name, graph)
    if (error) {
      setError(error)
      return
    }
    setNewName('')
    await materialGraphs.refreshList()
    setSelected({ name, kind })
  }

  const nameOk = GRAPH_NAME_RE.test(newName) && !list.some(graph => graph.name === newName)

  return (
    <div className={styles.root}>
      <div className={styles.list}>
        {KINDS.map(({ kind, title, empty }) => {
          const graphs = list.filter(graph => graph.kind === kind)
          return (
            <div key={kind} className={styles.kindTitle}>
              <div className={styles.sectionTitle}>{title}</div>
              {graphs.map(graph => (
                <button
                  key={graph.name}
                  className={`${styles.listItem} ${graph.name === selected?.name
                    ? styles.active
                    : ''}`}
                  onClick={() => setSelected({ name: graph.name, kind })}
                >
                  {graph.plugin
                    ? (
                        <>
                          {parseGraphName(graph.name)?.name}
                          <span className={styles.pluginBadge}>{graph.plugin}</span>
                        </>
                      )
                    : graph.name}
                  {graph.function && <span className={styles.pluginBadge}>subgraph</span>}
                </button>
              ))}
              {!graphs.length && <div className={styles.muted}>{empty}</div>}
            </div>
          )
        })}
        <div className={styles.newGraph}>
          <input
            className={styles.text}
            placeholder="new graph name"
            value={newName}
            onChange={e => setNewName(e.target.value.replace(/[^\w-]/g, ''))}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter' && nameOk)
                void create()
            }}
          />
          <select className={styles.kindSelect} value={newKind} onChange={e => setNewKind(e.target.value as NewKind)}>
            <option value="material">Material</option>
            <option value="logic">Logic</option>
            <option value="material-subgraph">Material subgraph</option>
            <option value="logic-subgraph">Logic subgraph</option>
          </select>
          <button disabled={!nameOk} onClick={() => void create()}>New</button>
        </div>
      </div>

      {error && <div className={styles.empty}>{error}</div>}
      {!error && !selected && <div className={styles.empty}>Pick a graph, or make a new one</div>}
      {!error && loaded && (
        <ReactFlowProvider key={loaded.name}>
          <GraphEditor
            initial={loaded}
            onSaved={() => void materialGraphs.refreshList()}
            onCopied={(name) => {
              void materialGraphs.refreshList().then(() => setSelected({ name, kind: loaded.kind }))
            }}
          />
        </ReactFlowProvider>
      )}
    </div>
  )
}
