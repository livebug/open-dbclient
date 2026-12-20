/**
 * Pure model for the interactive SQL lineage graph.
 *
 * The extension host and the webview bundle share this module: it has no `vscode` or DOM imports,
 * so the same graph shapes and layout are unit-tested in Node and rendered by the webview. The
 * graph view borrows dbt's resource-type vocabulary:
 *
 *   - `source`: an external table a script only reads;
 *   - `model`: a table or view a script produces;
 *   - `view` / `cte` / `temp`: declared resource kinds when the dialect/lineage reports them.
 *
 * Project-level graphs come from `analyzer.repoScan.graph` (script outputs + cross-script table
 * edges); older analyzers fall back to deriving edges from `files[].inputs/outputs`.
 * Script-level graphs come from `analyzer.lineage` and additionally carry column-level edges for
 * the details panel.
 */

import type {
  Lineage,
  LineageEdge,
  ProjectGraph,
  RepoScanFile,
} from '../../analyzer/protocol';

export type LineageMode = 'script' | 'project';

export type ResourceKind = 'source' | 'model' | 'view' | 'cte' | 'temp';

/** Legend order; the UI renders filters in this order. */
export const RESOURCE_KINDS: readonly ResourceKind[] = ['source', 'model', 'view', 'cte', 'temp'];

export interface LineageColumnEdge {
  readonly from: string;
  readonly to: string;
  readonly type?: string;
  readonly transform?: string;
  readonly condition?: string;
  readonly confirmed?: boolean;
}

export interface LineageGraphNode {
  readonly id: string;
  /** Last segment of the table id, shown as the node title. */
  readonly name: string;
  /** Everything before the last dot (empty for unqualified tables). */
  readonly schema: string;
  readonly kind: ResourceKind;
  /** Script producing the table, when known. */
  readonly producer?: string;
  readonly consumers?: readonly string[];
  /** Column names observed on column edges (script mode only). */
  readonly columns?: readonly string[];
}

export interface LineageGraphEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  /** Column edges behind this table dependency; 0 for fallback project graphs. */
  readonly columnCount: number;
}

export interface LineageGraphPayload {
  readonly mode: LineageMode;
  readonly title: string;
  readonly subtitle?: string;
  /** Current script name, used by the "open script" action in script mode. */
  readonly scriptName?: string;
  readonly nodes: readonly LineageGraphNode[];
  readonly edges: readonly LineageGraphEdge[];
  /** Column-level edges; only script mode has them. */
  readonly columnEdges?: readonly LineageColumnEdge[];
}

export interface GraphMeta {
  readonly title: string;
  readonly subtitle?: string;
  readonly scriptName?: string;
}

/** State pushed from the extension host to the lineage webview. */
export interface LineageWebviewState {
  readonly graph: LineageGraphPayload;
  readonly hasReport: boolean;
}

/** Messages the lineage webview sends to the extension host. */
export type LineageWebviewMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'refresh' }
  | { readonly type: 'openReport' }
  | { readonly type: 'openScript'; readonly script?: string }
  | { readonly type: 'runCommand'; readonly command: 'showLineage' | 'scanRepository' };

/** Message the extension host pushes to the lineage webview. */
export interface LineageStateMessage {
  readonly type: 'state';
  readonly state: LineageWebviewState | null;
  readonly locale?: string;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Splits a column id (`schema.table.column` or `table.column`) into its table and column parts. */
export function splitColumnId(id: string): { readonly table: string; readonly column: string } {
  const index = id.lastIndexOf('.');
  if (index <= 0) {
    return { table: id, column: '' };
  }
  return { table: id.slice(0, index), column: id.slice(index + 1) };
}

/** Splits a table key into its schema prefix and last table name segment. */
export function splitTableName(table: string): { readonly schema: string; readonly name: string } {
  const index = table.lastIndexOf('.');
  if (index <= 0) {
    return { schema: '', name: table };
  }
  return { schema: table.slice(0, index), name: table.slice(index + 1) };
}

function normaliseRawKind(raw: string | undefined): ResourceKind | undefined {
  const kind = (raw ?? '').toLowerCase();
  if (!kind) {
    return undefined;
  }
  if (kind.includes('cte') || kind === 'common_table_expression') {
    return 'cte';
  }
  if (kind.includes('temp')) {
    return 'temp';
  }
  if (kind.includes('view')) {
    return 'view';
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// script graph (analyzer.lineage)
// ---------------------------------------------------------------------------

/**
 * Builds the table-level graph for one script from `analyzer.lineage`.
 *
 * Column edges are aggregated into table edges; a physical table is a `model` when it is a target
 * and a `source` when it is only read. CTE/temp/view kinds come from the analyzer and are preserved
 * so the legend and filters match dbt's resource-type idea.
 */
export function buildScriptGraph(lineage: Lineage, meta: GraphMeta): LineageGraphPayload {
  const columnEdges: LineageColumnEdge[] = [];
  const targets = new Set<string>();
  const sources = new Set<string>();
  const rawNodes = new Map<string, string | undefined>();

  for (const node of lineage.nodes) {
    rawNodes.set(node.id, node.kind);
  }

  for (const edge of lineage.edges as readonly LineageEdge[]) {
    const from = splitColumnId(edge.from);
    const to = splitColumnId(edge.to);
    if (!from.table || !to.table) {
      continue;
    }
    targets.add(to.table);
    sources.add(from.table);
    if (!rawNodes.has(from.table)) {
      rawNodes.set(from.table, undefined);
    }
    if (!rawNodes.has(to.table)) {
      rawNodes.set(to.table, undefined);
    }
    columnEdges.push({
      from: edge.from,
      to: edge.to,
      ...(typeof edge.type === 'string' ? { type: edge.type } : {}),
      ...(typeof edge.transform === 'string' ? { transform: edge.transform } : {}),
      ...(typeof edge.condition === 'string' ? { condition: edge.condition } : {}),
      ...(typeof edge.confirmed === 'boolean' ? { confirmed: edge.confirmed } : {}),
    });
  }

  const columns = new Map<string, Set<string>>();
  const addColumn = (table: string, column: string): void => {
    if (!column) {
      return;
    }
    let set = columns.get(table);
    if (!set) {
      set = new Set<string>();
      columns.set(table, set);
    }
    set.add(column);
  };
  for (const edge of columnEdges) {
    const from = splitColumnId(edge.from);
    const to = splitColumnId(edge.to);
    addColumn(from.table, from.column);
    addColumn(to.table, to.column);
  }

  const nodes: LineageGraphNode[] = [];
  for (const [id, rawKind] of rawNodes) {
    const declared = normaliseRawKind(rawKind);
    const kind: ResourceKind = declared ?? (targets.has(id) ? 'model' : 'source');
    const { schema, name } = splitTableName(id);
    const cols = columns.get(id);
    nodes.push({
      id,
      name,
      schema,
      kind,
      ...(kind !== 'source' && meta.scriptName ? { producer: meta.scriptName } : {}),
      ...(cols ? { columns: [...cols].sort() } : {}),
    });
  }
  nodes.sort((a, b) => a.id.localeCompare(b.id));

  const edgeCounts = new Map<string, { readonly from: string; readonly to: string; count: number }>();
  for (const edge of columnEdges) {
    const from = splitColumnId(edge.from).table;
    const to = splitColumnId(edge.to).table;
    if (from === to) {
      continue;
    }
    const key = `${from}\u0000${to}`;
    const current = edgeCounts.get(key);
    if (current) {
      current.count += 1;
    } else {
      edgeCounts.set(key, { from, to, count: 1 });
    }
  }
  const edges: LineageGraphEdge[] = [...edgeCounts.values()]
    .map((edge) => ({
      id: `${edge.from}→${edge.to}`,
      from: edge.from,
      to: edge.to,
      columnCount: edge.count,
    }))
    .sort(compareEdges);

  return {
    mode: 'script',
    title: meta.title,
    ...(meta.subtitle ? { subtitle: meta.subtitle } : {}),
    ...(meta.scriptName ? { scriptName: meta.scriptName } : {}),
    nodes,
    edges,
    columnEdges,
  };
}

// ---------------------------------------------------------------------------
// project graph (analyzer.repoScan)
// ---------------------------------------------------------------------------

interface MutableNode {
  id: string;
  name: string;
  schema: string;
  kind: ResourceKind;
  producer?: string;
  consumers?: Set<string>;
}

/**
 * Builds the project graph from `repoScan.graph`, or derives one from file inputs/outputs when the
 * analyzer predates the graph field.
 */
export function buildProjectGraph(
  graph: ProjectGraph | undefined,
  files: readonly RepoScanFile[],
  meta: GraphMeta,
): LineageGraphPayload {
  const nodes = new Map<string, MutableNode>();
  const edgeCounts = new Map<string, { readonly from: string; readonly to: string; count: number }>();

  const ensureNode = (id: string, kind: ResourceKind): MutableNode => {
    let node = nodes.get(id);
    if (!node) {
      const { schema, name } = splitTableName(id);
      node = { id, name, schema, kind, consumers: new Set<string>() };
      nodes.set(id, node);
    }
    return node;
  };
  const addEdge = (from: string, to: string, columnCount = 0): void => {
    if (!from || !to || from === to) {
      return;
    }
    const key = `${from}\u0000${to}`;
    const current = edgeCounts.get(key);
    if (current) {
      current.count += columnCount;
    } else {
      edgeCounts.set(key, { from, to, count: columnCount });
    }
  };

  if (graph) {
    for (const source of graph.nodes) {
      const declared = normaliseRawKind(source.kind) ?? (source.kind === 'source' ? 'source' : 'model');
      const node = ensureNode(source.id, declared);
      node.kind = declared;
      node.name = source.name || node.name;
      node.schema = source.schema ?? node.schema;
      if (source.producer) {
        node.producer = source.producer;
      }
      for (const consumer of source.consumers ?? []) {
        node.consumers?.add(consumer);
      }
    }
    for (const edge of graph.edges) {
      addEdge(edge.from, edge.to, edge.columnCount ?? 0);
      ensureNode(edge.from, 'source');
      ensureNode(edge.to, 'model');
    }
  } else {
    // Older analyzer: derive table edges from each file's inputs → outputs. Resource kinds are
    // approximate (a produced table is a model, an external input a source); CTE/temp tables may
    // appear as models until the analyzer provides `graph`.
    const producers = new Map<string, Set<string>>();
    const consumers = new Map<string, Set<string>>();
    for (const file of files) {
      for (const output of file.outputs ?? []) {
        ensureNode(output, 'model');
        const set = producers.get(output) ?? new Set<string>();
        set.add(file.script);
        producers.set(output, set);
      }
      for (const input of file.inputs ?? []) {
        ensureNode(input, 'source');
        const set = consumers.get(input) ?? new Set<string>();
        set.add(file.script);
        consumers.set(input, set);
      }
      for (const input of file.inputs ?? []) {
        for (const output of file.outputs ?? []) {
          addEdge(input, output, 0);
        }
      }
    }
    for (const [id, set] of producers) {
      const node = ensureNode(id, 'model');
      // A producer can have been created earlier as a source (an earlier file reads it); the
      // producer always wins for a table written by some script.
      node.kind = 'model';
      const first = [...set].sort()[0];
      if (first) {
        node.producer = first;
      }
    }
    for (const [id, set] of consumers) {
      const node = ensureNode(id, 'source');
      node.consumers = set;
    }
  }

  const resultNodes: LineageGraphNode[] = [...nodes.values()]
    .map((node) => {
      const consumers = node.consumers && node.consumers.size > 0 ? [...node.consumers].sort() : undefined;
      return {
        id: node.id,
        name: node.name,
        schema: node.schema,
        kind: node.kind,
        ...(node.producer ? { producer: node.producer } : {}),
        ...(consumers ? { consumers } : {}),
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  const edges: LineageGraphEdge[] = [...edgeCounts.values()]
    .map((edge) => ({
      id: `${edge.from}→${edge.to}`,
      from: edge.from,
      to: edge.to,
      columnCount: edge.count,
    }))
    .sort(compareEdges);

  return {
    mode: 'project',
    title: meta.title,
    ...(meta.subtitle ? { subtitle: meta.subtitle } : {}),
    nodes: resultNodes,
    edges,
  };
}

function compareEdges(a: LineageGraphEdge, b: LineageGraphEdge): number {
  const byFrom = a.from.localeCompare(b.from);
  return byFrom !== 0 ? byFrom : a.to.localeCompare(b.to);
}

// ---------------------------------------------------------------------------
// layout
// ---------------------------------------------------------------------------

export interface LayoutOptions {
  readonly nodeWidth?: number;
  readonly nodeHeight?: number;
  readonly gapX?: number;
  readonly gapY?: number;
  readonly margin?: number;
}

export interface PositionedNode extends LineageGraphNode {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly layer: number;
}

export interface LineageLayout {
  readonly nodes: readonly PositionedNode[];
  readonly edges: readonly LineageGraphEdge[];
  readonly width: number;
  readonly height: number;
}

const DEFAULT_LAYOUT: Required<LayoutOptions> = {
  nodeWidth: 210,
  nodeHeight: 56,
  gapX: 80,
  gapY: 22,
  margin: 36,
};

interface Adjacency {
  readonly incoming: Map<string, string[]>;
  readonly outgoing: Map<string, string[]>;
}

function buildAdjacency(nodes: readonly LineageGraphNode[], edges: readonly LineageGraphEdge[]): Adjacency {
  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();
  for (const node of nodes) {
    incoming.set(node.id, []);
    outgoing.set(node.id, []);
  }
  for (const edge of edges) {
    if (edge.from === edge.to || !incoming.has(edge.to) || !outgoing.has(edge.from)) {
      continue;
    }
    outgoing.get(edge.from)?.push(edge.to);
    incoming.get(edge.to)?.push(edge.from);
  }
  return { incoming, outgoing };
}

/**
 * Layered left-to-right layout (dbt-like DAG): longest-path ranks for acyclic parts, scoped
 * barycenter ordering to reduce crossings, and a deterministic fallback for cycles.
 */
export function layoutGraph(
  nodes: readonly LineageGraphNode[],
  edges: readonly LineageGraphEdge[],
  options: LayoutOptions = {},
): LineageLayout {
  const sizes = { ...DEFAULT_LAYOUT, ...options };
  const validEdges = edges.filter((edge) => nodes.some((node) => node.id === edge.from)
    && nodes.some((node) => node.id === edge.to));
  if (nodes.length === 0) {
    return { nodes: [], edges: [], width: 0, height: 0 };
  }
  const adjacency = buildAdjacency(nodes, validEdges);
  const ids = nodes.map((node) => node.id).sort((a, b) => a.localeCompare(b));
  const layers = new Map<string, number>();

  const indegree = new Map<string, number>();
  for (const id of ids) {
    indegree.set(id, adjacency.incoming.get(id)?.length ?? 0);
  }
  const queue = ids.filter((id) => (indegree.get(id) ?? 0) === 0);
  while (queue.length > 0) {
    const id = queue.shift() as string;
    const layer = layers.get(id) ?? 0;
    for (const next of adjacency.outgoing.get(id) ?? []) {
      const nextLayer = layers.get(next) ?? 0;
      if (nextLayer < layer + 1) {
        layers.set(next, layer + 1);
      }
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) {
        queue.push(next);
      }
    }
  }
  // Cycle fallback: place unresolved nodes after any resolved predecessor; otherwise layer 0.
  for (const id of ids) {
    if (layers.has(id)) {
      continue;
    }
    let layer = 0;
    for (const prev of adjacency.incoming.get(id) ?? []) {
      if (layers.has(prev)) {
        layer = Math.max(layer, (layers.get(prev) ?? 0) + 1);
      }
    }
    layers.set(id, layer);
  }

  const maxLayer = Math.max(...layers.values());
  const byLayer: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const id of ids) {
    byLayer[layers.get(id) ?? 0].push(id);
  }

  // Barycenter ordering: a few alternating sweeps make chains read straight and diamonds readable.
  for (let pass = 0; pass < 4; pass += 1) {
    const leftToRight = pass % 2 === 0;
    const order = leftToRight
      ? byLayer.map((_, index) => index)
      : byLayer.map((_, index) => index).reverse();
    const positions = new Map<string, number>();
    for (const layer of byLayer) {
      layer.forEach((id, index) => positions.set(id, index));
    }
    for (const layerIndex of order) {
      const layer = byLayer[layerIndex];
      if (layer.length <= 1) {
        continue;
      }
      const neighbourLayers = leftToRight
        ? adjacency.incoming
        : adjacency.outgoing;
      const scored = layer.map((id, index) => {
        const neighbours = (neighbourLayers.get(id) ?? []).filter((n) => positions.has(n));
        const score = neighbours.length > 0
          ? neighbours.reduce((sum, n) => sum + (positions.get(n) ?? 0), 0) / neighbours.length
          : index;
        return { id, score, index };
      });
      scored.sort((a, b) => (a.score - b.score) || (a.index - b.index) || a.id.localeCompare(b.id));
      byLayer[layerIndex] = scored.map((entry) => entry.id);
      byLayer[layerIndex].forEach((id, index) => positions.set(id, index));
    }
  }

  const maxRows = Math.max(...byLayer.map((layer) => layer.length), 1);
  const positioned: PositionedNode[] = [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (let layerIndex = 0; layerIndex < byLayer.length; layerIndex += 1) {
    const layer = byLayer[layerIndex];
    const offset = ((maxRows - layer.length) * (sizes.nodeHeight + sizes.gapY)) / 2;
    layer.forEach((id, row) => {
      const node = byId.get(id);
      if (!node) {
        return;
      }
      positioned.push({
        ...node,
        x: sizes.margin + layerIndex * (sizes.nodeWidth + sizes.gapX),
        y: sizes.margin + offset + row * (sizes.nodeHeight + sizes.gapY),
        width: sizes.nodeWidth,
        height: sizes.nodeHeight,
        layer: layerIndex,
      });
    });
  }
  positioned.sort((a, b) => a.id.localeCompare(b.id));
  const width = sizes.margin * 2 + (maxLayer + 1) * sizes.nodeWidth + maxLayer * sizes.gapX;
  const height = sizes.margin * 2 + maxRows * sizes.nodeHeight + (maxRows - 1) * sizes.gapY;
  return { nodes: positioned, edges: validEdges, width, height };
}
