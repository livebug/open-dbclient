/**
 * Tests for the analyzer client: handshake, correlation, deadlines, cancellation and events.
 *
 * The fake in `testdata/` answers like the Go server is meant to, so these tests also pin the wire
 * shape the other side has to implement - a request is `{id, method, params}` and an answer is
 * `{id, ok, result}`. Each test owns its process and stops it in `finally`.
 *
 * Run with: node --test src/analyzer/AnalyzerClient.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { AnalyzerClient, CANCELLED_CODE } from './AnalyzerClient.ts';
import { AnalyzerError, AnalyzerProcess } from './AnalyzerProcess.ts';
import { ErrorCodes, Methods, type AnalyzerEventFrame } from './protocol.ts';
import { delay, startFakeAnalyzer, waitForState, type FakeAnalyzerMode } from './testdata/fakeAnalyzer.ts';

/** Starts the fake and wraps it in a client, so a test only has to dispose the client. */
function clientFor(mode: FakeAnalyzerMode, options: { maxRestarts?: number } = {}): {
  client: AnalyzerClient;
  analyzer: AnalyzerProcess;
} {
  const analyzer = startFakeAnalyzer(mode, { maxRestarts: options.maxRestarts ?? 0 });
  return { client: new AnalyzerClient({ process: analyzer }), analyzer };
}

function isAnalyzerError(code: string) {
  return (error: unknown): boolean => error instanceof AnalyzerError && error.code === code;
}

test('the handshake reports dialects, version and the ready event', async () => {
  const { client, analyzer } = clientFor('normal');
  const events: AnalyzerEventFrame[] = [];
  client.onEvent((event) => events.push(event));

  try {
    const result = await client.initialize('/workspace');
    assert.equal(result.ready, true);
    assert.equal(result.protocolVersion, 1);
    assert.deepEqual(result.dialects, ['hive', 'stasql', 'pgsql']);
    assert.equal(client.isInitialized, true);

    // The event is written by the server after its reply, so give the frame a moment to arrive.
    const deadline = Date.now() + 2_000;
    while (events.length === 0 && Date.now() < deadline) {
      await delay(10);
    }
    assert.equal(events[0]?.event, 'ready');
    assert.equal(events[0]?.type, 'event');
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('ping and info answer with the payload the server sent', async () => {
  const { client, analyzer } = clientFor('normal');
  try {
    const pong = await client.ping();
    assert.equal(pong.pong, 'pong');

    const info = await client.info();
    assert.equal(info.name, 'fake-analyzer');
    assert.equal(info.protocolVersion, 1);
    assert.equal(info.pid > 0, true);
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('an unknown method comes back as UNKNOWN_METHOD', async () => {
  const { client, analyzer } = clientFor('normal');
  try {
    await assert.rejects(
      client.request('analyzer.noSuchMethod', {}),
      isAnalyzerError(ErrorCodes.unknownMethod),
    );
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('a request with no answer times out with the protocol code', async () => {
  const { client, analyzer } = clientFor('silent');
  try {
    await assert.rejects(
      client.validate('SELECT 1', 'pgsql', { timeoutMs: 150 }),
      isAnalyzerError(ErrorCodes.timeout),
    );
    assert.equal(client.inFlight, 0);
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('a malformed frame is skipped, and the answer after it still arrives', async () => {
  const { client, analyzer } = clientFor('garbage');
  try {
    const result = await client.validate("INSERT INTO t VALUES ('INVALID')", 'pgsql');
    assert.equal(result.valid, false);
    assert.equal(result.diagnostics.length, 1);
    assert.equal(client.malformedFrames, 1);
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('aborting a request rejects it and forgets it', async () => {
  const { client, analyzer } = clientFor('silent');
  try {
    const controller = new AbortController();
    const pending = client.validate('SELECT 1', 'pgsql', { timeoutMs: 5_000, signal: controller.signal });
    await delay(50);
    controller.abort();
    await assert.rejects(pending, isAnalyzerError(CANCELLED_CODE));
    assert.equal(client.inFlight, 0);
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('an already-aborted signal never reaches the server', async () => {
  const { client, analyzer } = clientFor('normal');
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      client.validate('SELECT 1', 'pgsql', { signal: controller.signal }),
      isAnalyzerError(CANCELLED_CODE),
    );
    assert.equal(client.inFlight, 0);
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('a client with no binary rejects without spawning anything', async () => {
  const analyzer = new AnalyzerProcess({ binaryPath: undefined });
  const client = new AnalyzerClient({ process: analyzer });
  assert.equal(client.isAvailable, false);
  assert.equal(client.state, 'disabled');
  await assert.rejects(client.ping(), isAnalyzerError('UNAVAILABLE'));
  client.dispose();
  analyzer.dispose();
});

test('validate answers both ways', async () => {
  const { client, analyzer } = clientFor('normal');
  try {
    const valid = await client.validate('SELECT 1', 'pgsql');
    assert.equal(valid.valid, true);
    assert.equal(valid.diagnostics.length, 0);

    const invalid = await client.validate('SELECT INVALID', 'hive');
    assert.equal(invalid.valid, false);
    assert.equal(invalid.diagnostics[0]?.code, ErrorCodes.parseError);
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('format returns the text the server rendered', async () => {
  const { client, analyzer } = clientFor('normal');
  try {
    assert.equal(await client.format('select 1', 'pgsql', '  '), 'formatted:select 1');
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('lineage returns the graph the server sent', async () => {
  const { client, analyzer } = clientFor('normal');
  try {
    const lineage = await client.lineage('INSERT INTO summary SELECT amount FROM orders', 'pgsql', {
      connectionId: 'c1',
      scriptName: 'itest.sql',
    });
    assert.equal(lineage.nodes[0]?.id, 'public.orders');
    assert.equal(lineage.edges[0]?.from, 'public.orders.amount');
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('repoScan and query answer with the repository shapes', async () => {
  const { client, analyzer } = clientFor('normal');
  try {
    const scan = await client.repoScan('/repo', 'pgsql');
    assert.equal(scan.files[0]?.script, 'etl.sql');
    assert.equal(scan.successCount, 1);

    const result = await client.queryLineage('impact', 'public.orders', { depth: 2 });
    assert.equal(result.kind, 'impact');
    assert.equal(result.nodes[0], 'public.orders');
    assert.equal(result.edges[0]?.to, 'public.summary.total');
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('catalog.upsert accepts table metadata for the connection', async () => {
  const { client, analyzer } = clientFor('normal');
  try {
    await client.upsertCatalog('c1', [
      { schema: 'public', table: 'orders', columns: [{ name: 'id', type: 'bigint', primaryKey: true }] },
    ]);
    await client.clearCatalog('c1');
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('split returns the ranges the server sent', async () => {
  const { client, analyzer } = clientFor('normal');
  try {
    const statements = await client.split('SELECT 1; SELECT 2', 'pgsql');
    assert.equal(statements.length, 2);
    assert.deepEqual(statements[1].range.start, { line: 0, character: 10 });
    assert.deepEqual(statements[1].range.end, { line: 0, character: 18 });
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('stopping the process fails the requests in flight instead of hanging', async () => {
  const { client, analyzer } = clientFor('silent');
  try {
    const pending = client.validate('SELECT 1', 'pgsql', { timeoutMs: 10_000 });
    // The rejection is expected, and is claimed before the stop so Node does not see it as unhandled.
    const rejection = assert.rejects(pending, isAnalyzerError('UNAVAILABLE'));
    await delay(50);
    await analyzer.stop();
    await rejection;
    assert.equal(client.inFlight, 0);
    // The process is gone, so the client must not pretend it can still send.
    await assert.rejects(client.requestIfReady(Methods.ping, {}), isAnalyzerError('UNAVAILABLE'));
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('a crash is reported, and the supervisor brings the analyzer back', async () => {
  const { client, analyzer } = clientFor('crash-on-ping', { maxRestarts: 2 });
  try {
    await assert.rejects(client.ping(), isAnalyzerError('UNAVAILABLE'));
    await waitForState(analyzer, 'ready');
    assert.equal(client.isReady, true);
    // A restarted process has not been handed, so the handshake has to happen again.
    assert.equal(client.isInitialized, false);
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});

test('a disposed client refuses further requests', async () => {
  const { client, analyzer } = clientFor('normal');
  try {
    await client.ping();
    client.dispose();
    await assert.rejects(client.ping(), isAnalyzerError('UNAVAILABLE'));
  } finally {
    client.dispose();
    await analyzer.stop();
  }
});
