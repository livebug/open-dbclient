/**
 * The interactive SQL lineage view (bottom panel), borrowed from dbt's lineage graph:
 * typed resource nodes, a toggleable resource legend, search, pan/zoom/fit, and a details drawer
 * with column-level lineage. The extension host owns the data; this script owns rendering and
 * interaction only.
 */

import { setLocale, t } from '../../src/util/i18n';
import {
  layoutGraph,
  RESOURCE_KINDS,
  type LineageGraphEdge,
  type LineageGraphNode,
  type LineageGraphPayload,
  type LineageLayout,
  type LineageStateMessage,
  type LineageWebviewMessage,
  type LineageWebviewState,
  type PositionedNode,
  type ResourceKind,
} from '../../src/features/lineage/lineageGraphModel';

declare function acquireVsCodeApi<T = unknown>(): {
  postMessage(message: unknown): void;
  getState(): T | undefined;
  setState(state: T): void;
};

const vscode = acquireVsCodeApi();
const SVG_NS = 'http://www.w3.org/2000/svg';

const KIND_BADGES: Record<ResourceKind, string> = {
  source: 'SRC',
  model: 'MDL',
  view: 'VIEW',
  cte: 'CTE',
  temp: 'TMP',
};

/** Resource labels are looked up through literal t() calls so the i18n check can see every key. */
function kindLabel(kind: ResourceKind): string {
  switch (kind) {
    case 'source':
      return t('Source');
    case 'model':
      return t('Model');
    case 'view':
      return t('View');
    case 'cte':
      return t('CTE');
    case 'temp':
      return t('Temp');
  }
}

const ICONS: Record<string, string> = {
  graph: '<svg viewBox="0 0 64 48" aria-hidden="true"><rect x="2" y="8" width="20" height="14" rx="4"/><rect x="42" y="2" width="20" height="14" rx="4"/><rect x="42" y="32" width="20" height="14" rx="4"/><path d="M22 15h20M22 15c10 0 10 24 20 24" fill="none"/></svg>',
  report: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 1.5h6l4 4v9H3z" fill="none"/><path d="M9 1.5v4h4M5.5 8h5M5.5 10.5h5" fill="none"/></svg>',
  search: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="6.8" cy="6.8" r="4.2" fill="none"/><path d="M10 10l3.8 3.8" fill="none"/></svg>',
  fit: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" fill="none"/></svg>',
  plus: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" fill="none"/></svg>',
  minus: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10" fill="none"/></svg>',
  refresh: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.5-3.6M13 2v3.2h-3.2" fill="none"/></svg>',
  close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9" fill="none"/></svg>',
};

type Message = LineageWebviewMessage;

// ---------------------------------------------------------------------------
// element helpers
// ---------------------------------------------------------------------------

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) {
    element.className = className;
  }
  if (text !== undefined) {
    element.textContent = text;
  }
  return element;
}

function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) {
    element.setAttribute(name, value);
  }
  return element;
}

function icon(name: keyof typeof ICONS): HTMLSpanElement {
  const span = h('span', 'icon');
  span.innerHTML = ICONS[name] ?? '';
  return span;
}

function iconButton(name: keyof typeof ICONS, label: string, onClick: () => void, extraClass = ''): HTMLButtonElement {
  const button = h('button', `icon-btn${extraClass ? ` ${extraClass}` : ''}`);
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon(name));
  button.addEventListener('click', onClick);
  return button;
}

function post(message: Message): void {
  vscode.postMessage(message);
}

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

let state: LineageWebviewState | null = null;
let payload: LineageGraphPayload | null = null;
let layout: LineageLayout | null = null;
let positioned = new Map<string, PositionedNode>();
let visibleKinds = new Set<ResourceKind>();
let selectedId: string | null = null;
let query = '';
let transform = { scale: 1, tx: 0, ty: 0 };
let userMoved = false;
let matchIds: Set<string> | null = null;
let dragMoved = false;

let canvasEl: HTMLDivElement | null = null;
let svgEl: SVGSVGElement | null = null;
let viewportEl: SVGGElement | null = null;
let detailsEl: HTMLElement | null = null;
let legendEl: HTMLElement | null = null;
let searchEl: HTMLInputElement | null = null;
let statsEl: HTMLElement | null = null;
let matchEl: HTMLElement | null = null;
let hintEl: HTMLElement | null = null;
let zoomLabelEl: HTMLElement | null = null;
let resizeObserver: ResizeObserver | null = null;

// ---------------------------------------------------------------------------
// entry
// ---------------------------------------------------------------------------

window.addEventListener('message', (event: MessageEvent<LineageStateMessage>) => {
  const message = event.data;
  if (message?.type !== 'state') {
    return;
  }
  setLocale(message.locale ?? document.documentElement.lang);
  state = message.state;
  if (state) {
    renderWorkspace();
  } else {
    renderEmpty();
  }
});

window.addEventListener('resize', () => {
  if (!userMoved) {
    fitView();
  }
});

vscode.postMessage({ type: 'ready' });

// ---------------------------------------------------------------------------
// empty state
// ---------------------------------------------------------------------------

function renderEmpty(): void {
  const root = document.getElementById('app');
  if (!root) {
    return;
  }
  cleanupWorkspace();
  root.replaceChildren();

  const empty = h('div', 'empty');
  const art = h('div', 'empty-art');
  art.innerHTML = ICONS.graph;
  empty.append(
    art,
    h('h2', '', t('No lineage yet')),
    h('p', '', t('Show the lineage of the current SQL script, or scan the repository to see table dependencies.')),
  );
  const actions = h('div', 'empty-actions');
  const scriptButton = h('button', 'btn primary', t('Show current script'));
  scriptButton.type = 'button';
  scriptButton.addEventListener('click', () => post({ type: 'runCommand', command: 'showLineage' }));
  const scanButton = h('button', 'btn', t('Scan repository'));
  scanButton.type = 'button';
  scanButton.addEventListener('click', () => post({ type: 'runCommand', command: 'scanRepository' }));
  actions.append(scriptButton, scanButton);
  empty.append(actions);
  root.append(empty);
}

function cleanupWorkspace(): void {
  resizeObserver?.disconnect();
  resizeObserver = null;
  canvasEl = null;
  svgEl = null;
  viewportEl = null;
  detailsEl = null;
  legendEl = null;
  searchEl = null;
  statsEl = null;
  matchEl = null;
  hintEl = null;
  zoomLabelEl = null;
}

// ---------------------------------------------------------------------------
// workspace
// ---------------------------------------------------------------------------

function renderWorkspace(): void {
  const root = document.getElementById('app');
  if (!root || !state) {
    return;
  }
  cleanupWorkspace();
  payload = state.graph;
  selectedId = null;
  query = '';
  userMoved = false;
  dragMoved = false;
  matchIds = null;
  transform = { scale: 1, tx: 0, ty: 0 };
  const present = new Set(payload.nodes.map((node) => node.kind));
  visibleKinds = new Set(RESOURCE_KINDS.filter((kind) => present.has(kind)));
  layout = layoutGraph(payload.nodes, payload.edges);
  positioned = new Map(layout.nodes.map((node) => [node.id, node]));

  root.replaceChildren();
  const workspace = h('div', 'workspace');
  const topbar = h('header', 'topbar');
  const heading = h('div', 'heading');
  const mode = h('span', `mode-badge mode-${payload.mode}`);
  mode.textContent = payload.mode === 'script' ? t('Script') : t('Repository');
  const title = h('h1', 'title', payload.title);
  title.title = payload.title;
  heading.append(mode, title);
  if (payload.subtitle) {
    const subtitle = h('span', 'subtitle', payload.subtitle);
    subtitle.title = payload.subtitle;
    heading.append(subtitle);
  }
  const actions = h('div', 'top-actions');
  statsEl = h('span', 'stats');
  actions.append(statsEl);
  const reportButton = h('button', 'report-btn');
  reportButton.type = 'button';
  reportButton.title = t('Open Markdown report');
  reportButton.append(icon('report'), h('span', '', t('Report')));
  reportButton.disabled = !state.hasReport;
  reportButton.addEventListener('click', () => post({ type: 'openReport' }));
  actions.append(reportButton);
  topbar.append(heading, actions);

  const canvasArea = h('div', 'canvas-area');
  canvasEl = h('div', 'canvas');
  canvasEl.tabIndex = 0;
  canvasEl.setAttribute('role', 'application');
  canvasEl.setAttribute('aria-label', t('Lineage graph'));
  svgEl = svg('svg', { class: 'graph', role: 'img', 'aria-label': t('Lineage graph') });
  canvasEl.append(svgEl);
  hintEl = h('div', 'canvas-hint');
  hintEl.hidden = true;
  canvasEl.append(hintEl);
  detailsEl = h('aside', 'details');
  detailsEl.hidden = true;
  canvasArea.append(canvasEl, detailsEl);

  const bottombar = h('footer', 'bottombar');
  legendEl = h('div', 'legend');
  const tools = h('div', 'tools');
  const searchWrap = h('label', 'search');
  searchWrap.title = t('Search nodes');
  searchWrap.append(icon('search'));
  searchEl = h('input', 'search-input');
  searchEl.type = 'search';
  searchEl.placeholder = t('Search nodes');
  searchEl.setAttribute('aria-label', t('Search nodes'));
  searchEl.addEventListener('input', () => {
    query = searchEl?.value.trim() ?? '';
    renderGraph();
  });
  searchWrap.append(searchEl);
  matchEl = h('span', 'match-count');
  zoomLabelEl = h('span', 'zoom-label');
  tools.append(
    searchWrap,
    matchEl,
    iconButton('fit', t('Fit to view'), () => {
      userMoved = false;
      fitView();
    }),
    iconButton('minus', t('Zoom out'), () => zoomAround(1 / 1.2)),
    iconButton('plus', t('Zoom in'), () => zoomAround(1.2)),
    zoomLabelEl,
    iconButton('refresh', t('Refresh'), () => post({ type: 'refresh' })),
  );
  bottombar.append(legendEl, tools);

  workspace.append(topbar, canvasArea, bottombar);
  root.append(workspace);

  renderLegend();
  renderGraph();
  attachCanvasEvents();

  resizeObserver = new ResizeObserver(() => {
    if (!userMoved) {
      fitView();
    }
  });
  resizeObserver.observe(canvasEl);
  requestAnimationFrame(() => fitView());
}

// ---------------------------------------------------------------------------
// legend / node filters
// ---------------------------------------------------------------------------

function renderLegend(): void {
  if (!legendEl || !payload) {
    return;
  }
  legendEl.replaceChildren();
  const label = h('span', 'legend-label', t('Resource type'));
  legendEl.append(label);
  const counts = new Map<ResourceKind, number>();
  for (const node of payload.nodes) {
    counts.set(node.kind, (counts.get(node.kind) ?? 0) + 1);
  }
  for (const kind of RESOURCE_KINDS) {
    const count = counts.get(kind) ?? 0;
    if (count === 0) {
      continue;
    }
    const item = h('button', `legend-item kind-${kind}${visibleKinds.has(kind) ? ' active' : ''}`);
    item.type = 'button';
    item.setAttribute('aria-pressed', String(visibleKinds.has(kind)));
    item.tabIndex = 0;
    item.title = visibleKinds.has(kind) ? t('Hide {0}', kindLabel(kind)) : t('Show {0}', kindLabel(kind));
    const dot = h('span', 'legend-dot');
    item.append(dot, h('span', 'legend-name', kindLabel(kind)), h('span', 'legend-count', String(count)));
    item.addEventListener('click', () => {
      if (visibleKinds.has(kind)) {
        visibleKinds.delete(kind);
      } else {
        visibleKinds.add(kind);
      }
      if (selectedId) {
        const selectedKind = payload?.nodes.find((node) => node.id === selectedId)?.kind;
        if (!selectedKind || !visibleKinds.has(selectedKind)) {
          selectedId = null;
        }
      }
      renderLegend();
      renderGraph();
    });
    legendEl.append(item);
  }
}

function matchesQuery(node: LineageGraphNode, needle: string): boolean {
  const haystack = [
    node.id,
    node.name,
    node.schema,
    ...(node.columns ?? []),
    node.producer ?? '',
    ...(node.consumers ?? []),
  ].join('\n').toLowerCase();
  return haystack.includes(needle);
}

// ---------------------------------------------------------------------------
// SVG rendering
// ---------------------------------------------------------------------------

function renderGraph(): void {
  if (!svgEl || !layout || !payload) {
    return;
  }
  const visibleNodes = payload.nodes.filter((node) => visibleKinds.has(node.kind));
  const visibleIds = new Set(visibleNodes.map((node) => node.id));
  const visibleEdges = payload.edges.filter((edge) => visibleIds.has(edge.from) && visibleIds.has(edge.to));
  if (selectedId && !visibleIds.has(selectedId)) {
    selectedId = null;
  }
  matchIds = query ? new Set(visibleNodes.filter((node) => matchesQuery(node, query.toLowerCase())).map((node) => node.id)) : null;

  const neighbours = new Set<string>();
  if (selectedId) {
    neighbours.add(selectedId);
    for (const edge of visibleEdges) {
      if (edge.from === selectedId) {
        neighbours.add(edge.to);
      }
      if (edge.to === selectedId) {
        neighbours.add(edge.from);
      }
    }
  }
  const nodeFocused = (id: string): boolean =>
    (!matchIds || matchIds.has(id)) && (!selectedId || neighbours.has(id));
  const edgeFocused = (edge: LineageGraphEdge): boolean =>
    (!matchIds || matchIds.has(edge.from) || matchIds.has(edge.to))
    && (!selectedId || edge.from === selectedId || edge.to === selectedId);

  const defs = svg('defs');
  for (const [id, cssClass] of [['arrow', 'arrow'], ['arrow-active', 'arrow arrow-active'], ['arrow-dim', 'arrow arrow-dim']] as const) {
    const marker = svg('marker', {
      id,
      viewBox: '0 0 10 10',
      refX: '9',
      refY: '5',
      markerWidth: '6',
      markerHeight: '6',
      orient: 'auto-start-reverse',
      markerUnits: 'strokeWidth',
    });
    marker.append(svg('path', { d: 'M 0 0 L 10 5 L 0 10 z', class: cssClass }));
    defs.append(marker);
  }

  viewportEl = svg('g', { id: 'viewport' });
  const edgeLayer = svg('g', { class: 'edges' });
  const nodeLayer = svg('g', { class: 'nodes' });

  for (const edge of visibleEdges) {
    const from = positioned.get(edge.from);
    const to = positioned.get(edge.to);
    if (!from || !to) {
      continue;
    }
    const sx = from.x + from.width;
    const sy = from.y + from.height / 2;
    const tx = to.x;
    const ty = to.y + to.height / 2;
    let d: string;
    if (tx >= sx) {
      const bend = Math.max(36, (tx - sx) * 0.45);
      d = `M ${sx} ${sy} C ${sx + bend} ${sy}, ${tx - bend} ${ty}, ${tx} ${ty}`;
    } else {
      // Back edge (cycle): route below the cards so it stays readable.
      const drop = Math.max(54, Math.min(140, Math.abs(sx - tx) * 0.25));
      d = `M ${sx} ${sy} C ${sx + 70} ${sy + drop}, ${tx - 70} ${ty + drop}, ${tx - 2} ${ty + 4}`;
    }
    const active = selectedId !== null && (edge.from === selectedId || edge.to === selectedId);
    const classes = ['edge'];
    if (active) {
      classes.push('active');
    } else if (!edgeFocused(edge)) {
      classes.push('dim');
    }
    const path = svg('path', {
      d,
      class: classes.join(' '),
      'marker-end': active ? 'url(#arrow-active)' : classes.includes('dim') ? 'url(#arrow-dim)' : 'url(#arrow)',
    });
    const title = svg('title');
    title.textContent = t('{0} → {1} · {2} column(s)', edge.from, edge.to, edge.columnCount);
    path.append(title);
    edgeLayer.append(path);
  }
  viewportEl.append(edgeLayer);

  for (const node of visibleNodes) {
    const pos = positioned.get(node.id);
    if (!pos) {
      continue;
    }
    const focused = nodeFocused(node.id);
    const classes = ['node', `kind-${node.kind}`];
    if (node.id === selectedId) {
      classes.push('selected');
    }
    if (matchIds?.has(node.id)) {
      classes.push('match');
    }
    if (!focused) {
      classes.push('dim');
    }
    const group = svg('g', {
      class: classes.join(' '),
      transform: `translate(${pos.x}, ${pos.y})`,
      tabindex: '0',
      role: 'button',
      'aria-label': `${node.id} · ${kindLabel(node.kind)}`,
    });
    const tooltip = svg('title');
    tooltip.textContent = node.schema ? `${node.id} · ${kindLabel(node.kind)}` : `${node.name} · ${kindLabel(node.kind)}`;
    group.append(tooltip);

    group.append(svg('rect', { class: 'node-card', x: '0', y: '0', width: String(pos.width), height: String(pos.height), rx: '10' }));
    group.append(svg('rect', { class: 'node-icon', x: '12', y: '11', width: '34', height: '34', rx: '8' }));
    const badge = svg('text', { class: 'node-badge', x: '29', y: '32', 'text-anchor': 'middle' });
    badge.textContent = KIND_BADGES[node.kind];
    group.append(badge);

    const name = svg('text', { class: 'node-name', x: '56', y: '24' });
    name.textContent = truncate(node.name, 21);
    group.append(name);
    const meta = svg('text', { class: 'node-meta', x: '56', y: '40' });
    const metaText = node.schema ? truncate(node.schema, 26) : kindLabel(node.kind);
    meta.textContent = metaText;
    group.append(meta);

    group.addEventListener('click', (event) => {
      event.stopPropagation();
      selectNode(node.id);
    });
    group.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        selectNode(node.id);
      }
    });
    nodeLayer.append(group);
  }
  viewportEl.append(nodeLayer);
  svgEl.replaceChildren(defs, viewportEl);

  applyTransform();
  updateChrome(visibleNodes.length, visibleEdges.length);
  renderDetails();
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(1, max - 1))}…`;
}

function updateChrome(nodeCount: number, edgeCount: number): void {
  if (statsEl) {
    statsEl.textContent = t('{0} nodes · {1} edges', nodeCount, edgeCount);
  }
  if (matchEl) {
    matchEl.textContent = query && matchIds ? t('{0} match(es)', matchIds.size) : '';
  }
  if (hintEl) {
    if (nodeCount === 0) {
      hintEl.textContent = payload && payload.nodes.length === 0
        ? t('No lineage to show.')
        : visibleKinds.size === 0
          ? t('No resource types selected.')
          : t('No nodes match the current filters.');
      hintEl.hidden = false;
    } else if (query && matchIds && matchIds.size === 0) {
      hintEl.textContent = t('No nodes match “{0}”.', query);
      hintEl.hidden = false;
    } else {
      hintEl.hidden = true;
    }
  }
}

// ---------------------------------------------------------------------------
// pan / zoom
// ---------------------------------------------------------------------------

function applyTransform(): void {
  if (viewportEl) {
    viewportEl.setAttribute('transform', `translate(${transform.tx}, ${transform.ty}) scale(${transform.scale})`);
  }
  if (zoomLabelEl) {
    zoomLabelEl.textContent = `${Math.round(transform.scale * 100)}%`;
  }
}

function fitView(): void {
  if (!canvasEl || !layout || !viewportEl) {
    return;
  }
  const rect = canvasEl.getBoundingClientRect();
  if (rect.width < 20 || rect.height < 20 || layout.width <= 0 || layout.height <= 0) {
    // The view is in a hidden tab; its ResizeObserver calls fitView once it becomes visible.
    return;
  }
  const padding = 28;
  const scale = Math.min(1, Math.max(0.2, Math.min(
    (rect.width - padding * 2) / layout.width,
    (rect.height - padding * 2) / layout.height,
  )));
  transform = {
    scale,
    tx: (rect.width - layout.width * scale) / 2,
    ty: (rect.height - layout.height * scale) / 2,
  };
  applyTransform();
}

function zoomAround(factor: number, clientX?: number, clientY?: number): void {
  if (!canvasEl) {
    return;
  }
  const rect = canvasEl.getBoundingClientRect();
  const cx = clientX ?? rect.width / 2;
  const cy = clientY ?? rect.height / 2;
  const next = Math.min(2.5, Math.max(0.2, transform.scale * factor));
  const ratio = next / transform.scale;
  transform = {
    scale: next,
    tx: cx - (cx - transform.tx) * ratio,
    ty: cy - (cy - transform.ty) * ratio,
  };
  userMoved = true;
  applyTransform();
}

function attachCanvasEvents(): void {
  if (!canvasEl) {
    return;
  }
  let pointerId: number | null = null;
  let lastX = 0;
  let lastY = 0;
  let moved = 0;

  canvasEl.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) {
      return;
    }
    const target = event.target;
    if (target instanceof Element && target.closest('.node, button, input, .details')) {
      return;
    }
    pointerId = event.pointerId;
    lastX = event.clientX;
    lastY = event.clientY;
    moved = 0;
    dragMoved = false;
    canvasEl?.setPointerCapture(event.pointerId);
    canvasEl?.classList.add('panning');
  });
  canvasEl.addEventListener('pointermove', (event) => {
    if (pointerId === null || event.pointerId !== pointerId) {
      return;
    }
    const dx = event.clientX - lastX;
    const dy = event.clientY - lastY;
    lastX = event.clientX;
    lastY = event.clientY;
    moved += Math.abs(dx) + Math.abs(dy);
    if (moved > 3) {
      dragMoved = true;
    }
    transform = { ...transform, tx: transform.tx + dx, ty: transform.ty + dy };
    userMoved = true;
    applyTransform();
  });
  const release = (event: PointerEvent): void => {
    if (pointerId === null || event.pointerId !== pointerId) {
      return;
    }
    pointerId = null;
    canvasEl?.classList.remove('panning');
  };
  canvasEl.addEventListener('pointerup', release);
  canvasEl.addEventListener('pointercancel', release);
  canvasEl.addEventListener('click', (event) => {
    if (dragMoved) {
      dragMoved = false;
      return;
    }
    const target = event.target;
    if (target instanceof Element && target.closest('.node, button, input, .details')) {
      return;
    }
    if (selectedId) {
      selectNode(null);
    }
  });
  canvasEl.addEventListener('wheel', (event) => {
    event.preventDefault();
    const rect = canvasEl?.getBoundingClientRect();
    if (!rect) {
      return;
    }
    const factor = Math.exp(-event.deltaY * 0.0015);
    zoomAround(Math.min(1.4, Math.max(0.7, factor)), event.clientX - rect.left, event.clientY - rect.top);
  }, { passive: false });
}

// ---------------------------------------------------------------------------
// details drawer
// ---------------------------------------------------------------------------

function selectNode(id: string | null): void {
  selectedId = id;
  renderGraph();
}

function renderDetails(): void {
  if (!detailsEl || !payload) {
    return;
  }
  const node = selectedId ? payload.nodes.find((item) => item.id === selectedId) : undefined;
  if (!node) {
    detailsEl.hidden = true;
    detailsEl.replaceChildren();
    return;
  }
  detailsEl.replaceChildren();
  detailsEl.hidden = false;

  const header = h('div', 'details-head');
  const badge = h('span', `detail-badge kind-${node.kind}`, KIND_BADGES[node.kind]);
  const titles = h('div', 'detail-titles');
  const title = h('div', 'detail-title', node.name);
  title.title = node.id;
  titles.append(title, h('div', 'detail-id', node.id));
  const close = iconButton('close', t('Close details'), () => selectNode(null), 'details-close');
  header.append(badge, titles, close);
  detailsEl.append(header);

  const meta = h('div', 'meta-row');
  meta.append(h('span', `kind-pill kind-${node.kind}`, kindLabel(node.kind)));
  if (node.schema) {
    meta.append(h('span', 'meta-chip', node.schema));
  }
  if (node.kind === 'model' || node.kind === 'view') {
    meta.append(h('span', 'meta-chip', node.producer ? t('Produced by {0}', node.producer) : t('Produced by script')));
  }
  detailsEl.append(meta);

  const scripts = collectScripts(node);
  if (scripts.length > 0) {
    detailsEl.append(sectionTitle(t('Scripts')));
    const list = h('div', 'script-list');
    for (const entry of scripts) {
      const button = h('button', 'script-chip');
      button.type = 'button';
      button.title = t('Open script');
      button.append(h('span', 'script-name', entry.script), h('span', 'script-role', entry.role));
      button.addEventListener('click', () => post({ type: 'openScript', script: entry.script }));
      list.append(button);
    }
    detailsEl.append(list);
  }

  if (node.columns && node.columns.length > 0) {
    detailsEl.append(sectionTitle(t('Columns')));
    const chips = h('div', 'column-chips');
    for (const column of node.columns) {
      chips.append(h('span', 'column-chip', column));
    }
    detailsEl.append(chips);
  }

  const incoming = payload.edges.filter((edge) => edge.to === node.id && edge.from !== node.id);
  const outgoing = payload.edges.filter((edge) => edge.from === node.id && edge.to !== node.id);
  if (incoming.length + outgoing.length > 0) {
    detailsEl.append(sectionTitle(t('Table lineage')));
    const list = h('div', 'connection-list');
    for (const edge of incoming) {
      list.append(connectionRow('in', edge.from, edge.columnCount));
    }
    for (const edge of outgoing) {
      list.append(connectionRow('out', edge.to, edge.columnCount));
    }
    detailsEl.append(list);
  }

  if (payload.mode === 'script' && payload.columnEdges) {
    detailsEl.append(sectionTitle(t('Column lineage')));
    const related = payload.columnEdges.filter((edge) => {
      const fromTable = edge.from.slice(0, edge.from.lastIndexOf('.'));
      const toTable = edge.to.slice(0, edge.to.lastIndexOf('.'));
      return fromTable === node.id || toTable === node.id;
    });
    if (related.length === 0) {
      detailsEl.append(h('p', 'details-note', t('No column lineage for this table.')));
    } else {
      const limit = 100;
      const list = h('div', 'column-edges');
      for (const edge of related.slice(0, limit)) {
        const row = h('div', 'column-edge');
        const flow = h('div', 'column-flow');
        flow.append(h('code', 'column-from', edge.from), h('span', 'arrow-mark', '→'), h('code', 'column-to', edge.to));
        row.append(flow);
        const tags: string[] = [];
        if (edge.type) {
          tags.push(edge.type);
        }
        if (edge.transform) {
          tags.push(`${t('Transform')}: ${edge.transform}`);
        }
        if (edge.condition) {
          tags.push(`${t('Condition')}: ${edge.condition}`);
        }
        if (tags.length > 0) {
          row.append(h('div', 'column-meta', tags.join(' · ')));
        }
        list.append(row);
      }
      detailsEl.append(list);
      if (related.length > limit) {
        detailsEl.append(h('p', 'details-note', t('Showing the first {0} of {1} column edges.', limit, related.length)));
      }
    }
  }
}

function sectionTitle(text: string): HTMLElement {
  return h('h3', 'details-section', text);
}

function collectScripts(node: LineageGraphNode): Array<{ readonly script: string; readonly role: string }> {
  const entries: Array<{ script: string; role: string }> = [];
  const seen = new Set<string>();
  const add = (script: string | undefined, role: string): void => {
    if (!script || seen.has(script)) {
      return;
    }
    seen.add(script);
    entries.push({ script, role });
  };
  if (payload?.mode === 'script' && payload.scriptName) {
    add(payload.scriptName, t('current'));
  }
  if (node.producer !== payload?.scriptName) {
    add(node.producer, t('producer'));
  }
  for (const consumer of node.consumers ?? []) {
    if (consumer !== payload?.scriptName) {
      add(consumer, t('consumer'));
    }
  }
  return entries;
}

function connectionRow(direction: 'in' | 'out', other: string, count: number): HTMLButtonElement {
  const button = h('button', `connection-row ${direction}`);
  button.type = 'button';
  button.title = t('Select {0}', other);
  button.append(
    h('span', 'connection-arrow', direction === 'in' ? '←' : '→'),
    h('span', 'connection-name', other),
    h('span', 'connection-count', t('{0} column(s)', count)),
  );
  button.addEventListener('click', () => selectNode(other));
  return button;
}
