import test from 'node:test';
import assert from 'node:assert/strict';

import { renderLineageReport } from './lineageReport.ts';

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

test('a report without edges still shows the known table', () => {
  const report = renderLineageReport({
    nodes: [{ id: 'public.orders' }],
    edges: [],
  });
  assert.match(report, /\["public\.orders"\]/);
  assert.doesNotMatch(report, /## Column lineage/);
});
