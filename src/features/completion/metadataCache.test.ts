/**
 * Unit tests for the completion metadata cache's failure and refresh semantics.
 *
 * These run without a VS Code host: the cache's logger is injected, so the module no longer pulls in
 * the extension host just to be imported.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { MetadataCache } from './metadataCache.ts';
import type { MetadataService } from '../../service/MetadataService';
import type { ConnectionService } from '../../service/ConnectionService';

const BACKOFF_MS = 60_000;

function connections(): ConnectionService {
  return {
    isConnected: () => true,
    displayNameOf: () => 'test',
    urlOf: () => 'jdbc:test',
    catalogOf: () => undefined,
    capabilities: () => undefined,
  } as unknown as ConnectionService;
}

function table(name: string, schema: string): Record<string, unknown> {
  return { name, schema, catalog: undefined };
}

test('a failed table prefetch is not retried until the backoff expires', async () => {
  let now = 0;
  let schemaCalls = 0;
  const metadata = {
    schemas: async () => {
      schemaCalls++;
      throw new Error('boom');
    },
    catalogs: async () => [],
    tables: async () => [],
    columns: async () => [],
  } as unknown as MetadataService;
  const cache = new MetadataCache(metadata, connections(), { now: () => now });

  await cache.ensureTables('c1');
  assert.equal(schemaCalls, 1);

  await cache.ensureTables('c1');
  assert.equal(schemaCalls, 1, 'the failure is remembered during the backoff');

  now += BACKOFF_MS + 1;
  await cache.ensureTables('c1');
  assert.equal(schemaCalls, 2, 'the read is retried once the backoff has expired');
});

test('a partly failed prefetch publishes what arrived and retries after backoff', async () => {
  let now = 0;
  let tableCalls = 0;
  const metadata = {
    schemas: async () => ['a', 'b'],
    catalogs: async () => [],
    tables: async (scope: { schema?: string }) => {
      tableCalls++;
      if (scope.schema === 'b') {
        throw new Error('schema b failed');
      }
      return [table('t_a', 'a')];
    },
    columns: async () => [],
  } as unknown as MetadataService;
  const cache = new MetadataCache(metadata, connections(), { now: () => now });

  await cache.ensureTables('c1');
  assert.deepEqual(cache.tablesFor('c1')?.names, ['t_a'], 'the partial answer is usable');
  const callsAfterFirst = tableCalls;
  assert.equal(callsAfterFirst, 2);

  await cache.ensureTables('c1');
  assert.equal(tableCalls, callsAfterFirst, 'the partial failure is remembered');

  now += BACKOFF_MS + 1;
  await cache.ensureTables('c1');
  assert.ok(tableCalls > callsAfterFirst, 'the listing is read again after the backoff');
});

test('a load that finishes after invalidate is discarded', async () => {
  let resolveTables: ((rows: unknown[]) => void) | undefined;
  let tablesEntered: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    tablesEntered = resolve;
  });
  const gate = new Promise<unknown[]>((resolve) => {
    resolveTables = resolve;
  });
  let tableCalls = 0;
  const metadata = {
    schemas: async () => ['a'],
    catalogs: async () => [],
    tables: async () => {
      tableCalls++;
      if (tableCalls === 1) {
        tablesEntered?.();
        return gate;
      }
      return [table('fresh', 'a')];
    },
    columns: async () => [],
  } as unknown as MetadataService;
  const cache = new MetadataCache(metadata, connections(), {});

  const loading = cache.ensureTables('c1');
  await entered;
  cache.invalidate('c1');
  resolveTables?.([table('stale', 'a')]);
  await loading;

  assert.equal(cache.tablesFor('c1'), undefined, 'the stale answer is not published');
  await cache.ensureTables('c1');
  assert.equal(tableCalls, 2, 'the next read is a fresh one');
  assert.deepEqual(cache.tablesFor('c1')?.names, ['fresh']);
});

test('a failed column read is remembered but not cached as an empty table', async () => {
  let now = 0;
  let columnCalls = 0;
  let fail = true;
  const metadata = {
    schemas: async () => ['a'],
    catalogs: async () => [],
    tables: async () => [table('t', 'a')],
    columns: async () => {
      columnCalls++;
      if (fail) {
        throw new Error('column read failed');
      }
      return [{ name: 'id', displayType: 'int', primaryKey: true, remarks: undefined }];
    },
  } as unknown as MetadataService;
  const cache = new MetadataCache(metadata, connections(), { now: () => now });

  assert.deepEqual(await cache.columnsFor('c1', 't', 100), []);
  assert.equal(columnCalls, 1);

  assert.deepEqual(await cache.columnsFor('c1', 't', 100), []);
  assert.equal(columnCalls, 1, 'the failure is remembered during the backoff');

  now += BACKOFF_MS + 1;
  fail = false;
  const columns = await cache.columnsFor('c1', 't', 100);
  assert.equal(columnCalls, 2, 'the column read is retried');
  assert.equal(columns[0]?.name, 'id');
});
