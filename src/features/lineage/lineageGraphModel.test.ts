import test from 'node:test';
import assert from 'node:assert/strict';

import type { Lineage, ProjectGraph, RepoScanFile } from '../../analyzer/protocol.ts';
import {
  buildProjectGraph,
  buildScriptGraph,
  layoutGraph,
  splitColumnId,
  splitTableName,
  type LineageGraphEdge,
  type LineageGraphNode,
} from './lineageGraphModel.ts';

function node(id: string, kind: LineageGraphNode['kind']): LineageGraphNode {
  const parts = id.split('.');
  return { id, name: parts[parts.length - 1] ?? id, schema: parts.slice(0, -1).join('.'), kind };
}

test('splitColumnId handles schema.table.column and table.column', () => {
  assert.deepEqual(splitColumnId('ods.orders.amount'), { table: 'ods.orders', column: 'amount' });
  assert.deepEqual(splitColumnId('orders.amount'), { table: 'orders', column: 'amount' });
  assert.deepEqual(splitTableName('dws.mid'), { schema: 'dws', name: 'mid' });
  assert.deepEqual(splitTableName('mid'), { schema: '', name: 'mid' });
});

test('buildScriptGraph aggregates column edges and keeps cte/temp kinds', () => {
  const lineage: Lineage = {
    nodes: [
      { id: 'ods.src', kind: 'physical' },
      { id: 'c', kind: 'cte' },
      { id: 'dws.mid', kind: 'physical' },
    ],
    edges: [
      { from: 'ods.src.id', to: 'c.id', type: 'direct', confirmed: true },
      { from: 'c.id', to: 'dws.mid.id', type: 'direct', transform: 'id' },
      { from: 'dws.mid.id', to: 'dws.mid.id', type: 'direct' },
    ],
  };
  const graph = buildScriptGraph(lineage, { title: 'a.sql', scriptName: 'a.sql' });

  assert.equal(graph.mode, 'script');
  assert.deepEqual(graph.nodes.map((n) => [n.id, n.kind]), [
    ['c', 'cte'],
    ['dws.mid', 'model'],
    ['ods.src', 'source'],
  ]);
  assert.equal(graph.nodes.find((n) => n.id === 'c')?.producer, 'a.sql');
  assert.equal(graph.nodes.find((n) => n.id === 'ods.src')?.producer, undefined);
  assert.deepEqual(graph.nodes.find((n) => n.id === 'dws.mid')?.columns, ['id']);

  // A self column edge stays in the detail list but not as a self table loop.
  assert.deepEqual(graph.edges.map((e) => [e.from, e.to, e.columnCount]), [
    ['c', 'dws.mid', 1],
    ['ods.src', 'c', 1],
  ]);
  assert.equal(graph.columnEdges?.length, 3);
});

test('buildScriptGraph classifies an untyped physical target as model and untyped source as source', () => {
  const lineage: Lineage = {
    nodes: [{ id: 'raw.events' }, { id: 'mart.daily' }],
    edges: [{ from: 'raw.events.id', to: 'mart.daily.id' }],
  };
  const graph = buildScriptGraph(lineage, { title: 'daily.sql' });
  assert.equal(graph.nodes.find((n) => n.id === 'raw.events')?.kind, 'source');
  assert.equal(graph.nodes.find((n) => n.id === 'mart.daily')?.kind, 'model');
  assert.equal(graph.edges[0]?.columnCount, 1);
});

test('buildProjectGraph uses the analyzer graph when present', () => {
  const graph: ProjectGraph = {
    nodes: [
      { id: 'ods.src', name: 'src', schema: 'ods', kind: 'source', consumers: ['a', 'b'] },
      { id: 'dws.mid', name: 'mid', schema: 'dws', kind: 'model', producer: 'a', consumers: ['b'] },
      { id: 'app.rpt', name: 'rpt', schema: 'app', kind: 'model', producer: 'b' },
      { id: 'app.v', name: 'v', schema: 'app', kind: 'view', producer: 'c' },
    ],
    edges: [
      { from: 'ods.src', to: 'dws.mid', columnCount: 2 },
      { from: 'dws.mid', to: 'app.rpt', columnCount: 1 },
      { from: 'ods.src', to: 'app.v', columnCount: 1 },
    ],
  };
  const files: RepoScanFile[] = [{ script: 'a', path: 'a.sql', success: true, skipped: 0, edgeCount: 2 }];
  const result = buildProjectGraph(graph, files, { title: 'repo' });

  assert.equal(result.mode, 'project');
  assert.deepEqual(result.nodes.map((n) => [n.id, n.kind]), [
    ['app.rpt', 'model'],
    ['app.v', 'view'],
    ['dws.mid', 'model'],
    ['ods.src', 'source'],
  ]);
  assert.equal(result.nodes.find((n) => n.id === 'dws.mid')?.producer, 'a');
  assert.deepEqual(result.nodes.find((n) => n.id === 'ods.src')?.consumers, ['a', 'b']);
  assert.equal(result.nodes.find((n) => n.id === 'app.v')?.kind, 'view');
  assert.deepEqual(result.edges.map((e) => [e.from, e.to, e.columnCount]), [
    ['dws.mid', 'app.rpt', 1],
    ['ods.src', 'app.v', 1],
    ['ods.src', 'dws.mid', 2],
  ]);
});

test('buildProjectGraph fallback promotes a table read before it is produced', () => {
  // b.sql (read first) treats dws.mid as an input; a.sql later produces it. The producer must win.
  const files: RepoScanFile[] = [
    { script: 'b.sql', path: 'b.sql', success: true, skipped: 0, edgeCount: 1, inputs: ['dws.mid'], outputs: ['app.rpt'] },
    { script: 'a.sql', path: 'a.sql', success: true, skipped: 0, edgeCount: 1, inputs: ['ods.src'], outputs: ['dws.mid'] },
  ];
  const result = buildProjectGraph(undefined, files, { title: 'repo' });
  assert.equal(result.nodes.find((n) => n.id === 'dws.mid')?.kind, 'model');
  assert.equal(result.nodes.find((n) => n.id === 'dws.mid')?.producer, 'a.sql');
  assert.equal(result.nodes.find((n) => n.id === 'ods.src')?.kind, 'source');
});

test('buildProjectGraph keeps temporary tables as temp resources', () => {
  const graph: ProjectGraph = {
    nodes: [
      { id: 'ods.src', name: 'src', schema: 'ods', kind: 'source', consumers: ['e'] },
      { id: 'tmp.stage', name: 'stage', schema: 'tmp', kind: 'temp', producer: 'e', consumers: ['f'] },
      { id: 'app.rpt2', name: 'rpt2', schema: 'app', kind: 'model', producer: 'f' },
    ],
    edges: [
      { from: 'ods.src', to: 'tmp.stage', columnCount: 1 },
      { from: 'tmp.stage', to: 'app.rpt2', columnCount: 1 },
    ],
  };
  const result = buildProjectGraph(graph, [], { title: 'repo' });
  assert.equal(result.nodes.find((n) => n.id === 'tmp.stage')?.kind, 'temp');
  assert.equal(result.nodes.find((n) => n.id === 'tmp.stage')?.producer, 'e');
  assert.deepEqual(result.edges.map((e) => [e.from, e.to]), [
    ['ods.src', 'tmp.stage'],
    ['tmp.stage', 'app.rpt2'],
  ]);
});

test('buildProjectGraph falls back to file inputs/outputs for older analyzers', () => {
  const files: RepoScanFile[] = [
    { script: 'a.sql', path: 'a.sql', success: true, skipped: 0, edgeCount: 1, inputs: ['ods.src'], outputs: ['dws.mid'] },
    { script: 'b.sql', path: 'b.sql', success: true, skipped: 0, edgeCount: 1, inputs: ['dws.mid'], outputs: ['app.rpt'] },
  ];
  const result = buildProjectGraph(undefined, files, { title: 'repo' });

  assert.deepEqual(result.nodes.map((n) => [n.id, n.kind, n.producer]), [
    ['app.rpt', 'model', 'b.sql'],
    ['dws.mid', 'model', 'a.sql'],
    ['ods.src', 'source', undefined],
  ]);
  assert.deepEqual(result.edges.map((e) => [e.from, e.to]), [
    ['dws.mid', 'app.rpt'],
    ['ods.src', 'dws.mid'],
  ]);
  assert.deepEqual(result.nodes.find((n) => n.id === 'ods.src')?.consumers, ['a.sql']);
});

test('layoutGraph puts a chain in increasing layers and keeps it deterministic', () => {
  const nodes = [node('c', 'model'), node('a', 'source'), node('b', 'model')];
  const edges: LineageGraphEdge[] = [
    { id: 'a→b', from: 'a', to: 'b', columnCount: 1 },
    { id: 'b→c', from: 'b', to: 'c', columnCount: 1 },
  ];
  const first = layoutGraph(nodes, edges);
  const second = layoutGraph(nodes, edges);
  assert.deepEqual(first, second);
  assert.deepEqual(
    [...first.nodes].map((n) => [n.id, n.layer]),
    [['a', 0], ['b', 1], ['c', 2]],
  );
  assert.ok((first.nodes.find((n) => n.id === 'a')?.x ?? 0) < (first.nodes.find((n) => n.id === 'c')?.x ?? 0));
  assert.ok(first.width > 0 && first.height > 0);
});

test('layoutGraph spreads a diamond and tolerates cycles and missing endpoints', () => {
  const nodes = [
    node('a', 'source'),
    node('b', 'model'),
    node('c', 'model'),
    node('d', 'model'),
    node('loop1', 'model'),
    node('loop2', 'model'),
  ];
  const edges: LineageGraphEdge[] = [
    { id: '1', from: 'a', to: 'b', columnCount: 1 },
    { id: '2', from: 'a', to: 'c', columnCount: 1 },
    { id: '3', from: 'b', to: 'd', columnCount: 1 },
    { id: '4', from: 'c', to: 'd', columnCount: 1 },
    { id: '5', from: 'loop1', to: 'loop2', columnCount: 1 },
    { id: '6', from: 'loop2', to: 'loop1', columnCount: 1 },
    { id: '7', from: 'a', to: 'ghost', columnCount: 1 },
  ];
  const layout = layoutGraph(nodes, edges);
  assert.equal(layout.nodes.length, 6);
  assert.equal(layout.edges.length, 6, 'edge to a missing node is dropped');
  assert.equal(layout.nodes.find((n) => n.id === 'd')?.layer, 2);
  const b = layout.nodes.find((n) => n.id === 'b');
  const c = layout.nodes.find((n) => n.id === 'c');
  assert.equal(b?.x, c?.x);
  assert.notEqual(b?.y, c?.y);
});
