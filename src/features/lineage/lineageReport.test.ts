import test from 'node:test';
import assert from 'node:assert/strict';

import { renderLineageReport, renderQueryReport, renderRepoScanReport } from './lineageReport.ts';

test('a lineage report has a table graph and the column edges', () => {
  const report = renderLineageReport({
    nodes: [{ id: 'public.orders', kind: 'physical' }],
    edges: [
      {
        from: 'public.orders.amount',
        to: 'public.summary.total',
        type: 'direct',
        transform: 'MAX',
        condition: 'amount > 0',
        confirmed: true,
      },
      {
        from: 'public.orders.id',
        to: 'public.summary.customer_id',
        type: 'direct',
        confirmed: true,
      },
    ],
  });

  assert.match(report, /# SQL Lineage/);
  assert.match(report, /```mermaid/);
  // Both tables appear; the second one exists only through the edges' column ids.
  assert.match(report, /\["public\.orders"\]/);
  assert.match(report, /\["public\.summary"\]/);
  // Two column edges produce one table-level edge after de-duplication.
  assert.equal(report.match(/--> /g)?.length, 1);
  assert.match(report, /public\.orders\.amount/);
  assert.match(report, /public\.summary\.total/);
  assert.match(report, /MAX/);
  assert.match(report, /amount > 0/);
});

test('a repository scan report lists scripts and their errors', () => {
  const report = renderRepoScanReport({
    files: [
      {
        script: 'etl.sql',
        path: '/repo/etl.sql',
        success: true,
        skipped: 0,
        edgeCount: 2,
        outputs: ['public.summary'],
        inputs: ['public.orders'],
      },
      {
        script: 'broken.sql',
        path: '/repo/broken.sql',
        success: false,
        errors: ['parse: unexpected token'],
        skipped: 1,
        edgeCount: 0,
      },
    ],
    durationMillis: 12,
    successCount: 1,
    errorCount: 1,
  });
  assert.match(report, /# SQL Repository Scan/);
  assert.match(report, /etl\.sql/);
  assert.match(report, /broken\.sql/);
  assert.match(report, /parse: unexpected token/);
  assert.match(report, /2 file\(s\), 1 succeeded, 1 failed, 12 ms/);
});

test('an impact query report lists nodes and column edges', () => {
  const report = renderQueryReport('impact', 'public.orders', {
    kind: 'impact',
    nodes: ['public.orders', 'public.summary'],
    edges: [
      {
        from: 'public.orders.amount',
        to: 'public.summary.total',
        type: 'direct',
        confirmed: true,
      },
    ],
  });
  assert.match(report, /# SQL Impact Analysis/);
  assert.match(report, /impact/);
  assert.match(report, /public\.orders/);
  assert.match(report, /public\.summary/);
  assert.match(report, /public\.summary\.total/);
});

test('a report without edges still shows the known table', () => {
  const report = renderLineageReport({
    nodes: [{ id: 'public.orders' }],
    edges: [],
  });
  assert.match(report, /\["public\.orders"\]/);
  assert.doesNotMatch(report, /## Column lineage/);
});
