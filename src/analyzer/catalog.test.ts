import test from 'node:test';
import assert from 'node:assert/strict';

import {
  catalogTableOf,
  missingRequiredTables,
  qualifiedRequiredTable,
  requiredTableKey,
} from './catalog.ts';

test('a table key is case-insensitive on the name and includes catalog and schema', () => {
  assert.equal(
    requiredTableKey({ catalog: 'db', schema: 'public', table: 'Orders' }),
    requiredTableKey({ catalog: 'db', schema: 'public', table: 'orders' }),
  );
  assert.notEqual(
    requiredTableKey({ schema: 'a', table: 't' }),
    requiredTableKey({ schema: 'b', table: 't' }),
  );
});

test('a qualified name keeps only the parts that exist', () => {
  assert.equal(qualifiedRequiredTable({ catalog: 'db', schema: 'public', table: 't' }), 'db.public.t');
  assert.equal(qualifiedRequiredTable({ schema: 'public', table: 't' }), 'public.t');
  assert.equal(qualifiedRequiredTable({ table: 't' }), 't');
});

test('only tables not already pushed are missing', () => {
  const pushed = new Set([requiredTableKey({ schema: 'public', table: 'orders' })]);
  const missing = missingRequiredTables(
    [
      { schema: 'public', table: 'orders' },
      { schema: 'public', table: 'customers' },
    ],
    pushed,
  );
  assert.deepEqual(missing, [{ schema: 'public', table: 'customers' }]);
});

test('a catalog entry carries the column comment, type and primary-key flag', () => {
  const entry = catalogTableOf(
    { catalog: 'db', schema: 'public', table: 'orders' },
    [{ name: 'id', displayType: 'bigint', remarks: '主键', primaryKey: true }],
  );
  assert.deepEqual(entry, {
    catalog: 'db',
    schema: 'public',
    table: 'orders',
    columns: [{ name: 'id', type: 'bigint', comment: '主键', primaryKey: true }],
  });
});
