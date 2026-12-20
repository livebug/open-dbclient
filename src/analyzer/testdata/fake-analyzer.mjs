#!/usr/bin/env node
/**
 * A stand-in for `sql-analyzer --mode serve`, for the client's unit tests.
 *
 * Deliberately a plain script with no dependencies: the point of the tests that use it is to exercise
 * the *process* boundary - a real child, real pipes, real NDJSON framing - rather than a mocked
 * transport. The Go server does not exist yet on the other side of this repository, and a test double
 * that answers correctly is also the executable form of the contract the Go side has to satisfy.
 *
 * Usage: node fake-analyzer.mjs <mode>
 *
 *   normal          every method answers; validate reports PARSE_ERROR when the text contains INVALID
 *   silent          validates are never answered  (the client must time out)
 *   garbage         a malformed line is written before each validate answer
 *   crash-on-ping   exits with code 3 when pinged  (the supervisor must restart it)
 *   ignore-shutdown acks nothing on system.shutdown and stays up (the client must terminate it)
 *
 * Not a test file itself: `node --test "src/**\/*.test.ts"` only collects `.test.ts`, and neither tsc
 * nor eslint looks inside this directory.
 */

import { createInterface } from 'node:readline';

const mode = process.argv[2] ?? 'normal';
const DIALECTS = ['hive', 'stasql', 'pgsql'];
const VERSION = '0.0.0-fake';

const write = (frame) => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};
const respond = (id, result) => write({ id, ok: true, result });
const fail = (id, code, message) => write({ id, ok: false, error: { code, message } });

/** Answers one request. Returns false when the frame should be ignored. */
function handle(frame) {
  const { id, method, params = {} } = frame ?? {};
  if (typeof method !== 'string') {
    fail(typeof id === 'string' ? id : '0', 'BAD_REQUEST', 'the request had no method');
    return;
  }

  switch (method) {
    case 'system.ping':
      if (mode === 'crash-on-ping') {
        process.exit(3);
      }
      respond(id, { pong: 'pong' });
      return;

    case 'system.info':
      respond(id, {
        name: 'fake-analyzer',
        version: VERSION,
        protocolVersion: 1,
        dialects: DIALECTS,
        pid: process.pid,
      });
      return;

    case 'analyzer.initialize':
      if (params.protocolVersion !== 1) {
        fail(id, 'PROTOCOL_MISMATCH', `protocol ${params.protocolVersion} is not supported`);
        return;
      }
      respond(id, { ready: true, protocolVersion: 1, version: VERSION, dialects: DIALECTS });
      write({ type: 'event', event: 'ready', params: { version: VERSION, dialects: DIALECTS } });
      return;

    case 'analyzer.validate':
      if (mode === 'silent') {
        return;
      }
      if (mode === 'garbage') {
        // A line that is not JSON, as a server that mixed a log line into stdout would produce.
        process.stdout.write('{ this is not a frame\n');
      }
      if (typeof params.text !== 'string') {
        fail(id, 'BAD_REQUEST', 'text is required');
        return;
      }
      respond(
        id,
        params.text.includes('INVALID')
          ? {
              valid: false,
              diagnostics: [
                {
                  severity: 'error',
                  code: 'PARSE_ERROR',
                  message: 'unexpected token near INVALID',
                  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } },
                },
              ],
            }
          : { valid: true, diagnostics: [] },
      );
      return;

    case 'analyzer.split':
      // Two statements, split at the separator; the range stops before the semicolon, like the
      // TypeScript scanner's start/end.
      respond(id, {
        statements: [
          { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } } },
          { range: { start: { line: 0, character: 10 }, end: { line: 0, character: 18 } } },
        ],
      });
      return;

    case 'catalog.upsert':
    case 'catalog.clear':
      respond(id, {});
      return;

    case 'analyzer.format':
      respond(id, { text: `formatted:${params.text ?? ''}` });
      return;

    case 'analyzer.lineage':
      respond(id, {
        nodes: [{ id: 'public.orders', kind: 'physical' }],
        edges: [
          {
            from: 'public.orders.amount',
            to: 'public.summary.total',
            type: 'direct',
            confirmed: true,
          },
        ],
      });
      return;

    case 'analyzer.repoScan':
      respond(id, {
        files: [
          {
            script: 'etl.sql',
            path: '/repo/etl.sql',
            success: true,
            skipped: 0,
            edgeCount: 1,
            outputs: ['public.summary'],
            inputs: ['public.orders'],
          },
        ],
        durationMillis: 1,
        successCount: 1,
        errorCount: 0,
        graph: {
          nodes: [
            {
              id: 'public.orders',
              name: 'orders',
              schema: 'public',
              kind: 'source',
              consumers: ['etl'],
            },
            {
              id: 'public.summary',
              name: 'summary',
              schema: 'public',
              kind: 'model',
              producer: 'etl',
            },
          ],
          edges: [{ from: 'public.orders', to: 'public.summary', columnCount: 1 }],
        },
      });
      return;

    case 'analyzer.query':
      respond(id, {
        kind: params.kind ?? 'upstream',
        nodes: ['public.orders'],
        edges: [
          {
            from: 'public.orders.amount',
            to: 'public.summary.total',
            type: 'direct',
            confirmed: true,
          },
        ],
      });
      return;

    case 'system.shutdown':
      if (mode === 'ignore-shutdown') {
        return;
      }
      respond(id, {});
      setTimeout(() => process.exit(0), 10);
      return;

    default:
      fail(id, 'UNKNOWN_METHOD', `unknown method '${method}'`);
  }
}

const lines = createInterface({ input: process.stdin, terminal: false });
lines.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return;
  }
  let frame;
  try {
    frame = JSON.parse(trimmed);
  } catch {
    fail('0', 'BAD_REQUEST', 'the frame is not valid JSON');
    return;
  }
  handle(frame);
});

// stdin closing is the protocol's other way of saying "stop".
lines.on('close', () => {
  process.exit(0);
});
