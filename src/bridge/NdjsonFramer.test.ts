/**
 * Tests for newline-delimited JSON framing.
 *
 * The two failure modes these pin down are the ones that are invisible until production: a UTF-8
 * character split across reads arriving as replacement characters, and a stream with no newline growing
 * until the extension host runs out of memory instead of failing the requests waiting on it.
 *
 * Run with: node --test src/bridge/NdjsonFramer.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { NdjsonFramer } from './NdjsonFramer.ts';

interface Harness {
  readonly frames: unknown[];
  readonly raw: string[];
  readonly malformed: string[];
}

function createFramer(options: ConstructorParameters<typeof NdjsonFramer>[2] = {}): {
  framer: NdjsonFramer;
  seen: Harness;
} {
  const seen: Harness = { frames: [], raw: [], malformed: [] };
  const framer = new NdjsonFramer(
    (value, raw) => {
      seen.frames.push(value);
      seen.raw.push(raw);
    },
    (raw) => seen.malformed.push(raw),
    options,
  );
  return { framer, seen };
}

const encode = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8'));

test('a complete frame is delivered with its raw text', () => {
  const { framer, seen } = createFramer();
  framer.push(encode('{"id":"1","ok":true,"result":42}\n'));
  assert.deepEqual(seen.frames, [{ id: '1', ok: true, result: 42 }]);
  assert.deepEqual(seen.raw, ['{"id":"1","ok":true,"result":42}']);
});

test('an incomplete frame is held until its newline arrives', () => {
  const { framer, seen } = createFramer();
  framer.push(encode('{"id":"1"'));
  assert.equal(seen.frames.length, 0);
  assert.equal(framer.pendingLength, '{"id":"1"'.length);

  framer.push(encode(',"ok":true}\n'));
  assert.deepEqual(seen.frames, [{ id: '1', ok: true }]);
  assert.equal(framer.pendingLength, 0);
});

test('several frames in one chunk are delivered in order', () => {
  const { framer, seen } = createFramer();
  framer.push(encode('{"n":1}\n{"n":2}\n{"n":3}\n'));
  assert.deepEqual(seen.frames, [{ n: 1 }, { n: 2 }, { n: 3 }]);
});

test('a carriage return before the newline is not part of the frame', () => {
  const { framer, seen } = createFramer();
  framer.push(encode('{"n":1}\r\n'));
  assert.deepEqual(seen.frames, [{ n: 1 }]);
  assert.deepEqual(seen.raw, ['{"n":1}']);
});

test('blank lines are skipped rather than reported as malformed', () => {
  const { framer, seen } = createFramer();
  framer.push(encode('\n\r\n{"n":1}\n'));
  assert.deepEqual(seen.frames, [{ n: 1 }]);
  assert.deepEqual(seen.malformed, []);
});

test('a UTF-8 character split across chunks survives the boundary', () => {
  const payload = JSON.stringify({ id: '1', text: '生产库表名' });
  const bytes = Buffer.from(`${payload}\n`, 'utf8');

  // Split inside the first non-ASCII character: every byte before it is ASCII, so this is guaranteed to
  // land in the middle of a multi-byte sequence rather than between characters.
  const firstNonAscii = bytes.findIndex((byte) => byte >= 0x80);
  assert.ok(firstNonAscii > 0, 'the fixture must contain non-ASCII text');
  const split = firstNonAscii + 1;

  const { framer, seen } = createFramer();
  framer.push(new Uint8Array(bytes.subarray(0, split)));
  framer.push(new Uint8Array(bytes.subarray(split)));

  assert.deepEqual(seen.frames, [{ id: '1', text: '生产库表名' }]);
  assert.deepEqual(seen.raw, [payload]);
});

test('a malformed frame is reported and does not stop the next one', () => {
  const { framer, seen } = createFramer();
  framer.push(encode('not json\n{"n":1}\n'));
  assert.equal(seen.malformed.length, 1);
  assert.equal(seen.malformed[0], 'not json');
  assert.deepEqual(seen.frames, [{ n: 1 }]);
});

test('a buffer that grows past the limit is refused once and cleared', () => {
  let overflows: number[] = [];
  const { framer } = createFramer({
    maxBytes: 64,
    onOverflow: (pendingBytes) => overflows.push(pendingBytes),
  });

  framer.push(encode('x'.repeat(65)));
  assert.deepEqual(overflows, [65]);
  assert.equal(framer.pendingBytes, 0);
  assert.equal(framer.pendingLength, 0);
  assert.equal(framer.overflowCount, 1);

  // Still no boundary: the refused frame keeps being discarded, and the episode is not reported again.
  framer.push(encode('x'.repeat(65)));
  assert.equal(overflows.length, 1);
  assert.equal(framer.pendingBytes, 0);
});

test('reading resumes with the frame after a refused one', () => {
  const overflows: number[] = [];
  const { framer, seen } = createFramer({
    maxBytes: 32,
    onOverflow: (pendingBytes) => overflows.push(pendingBytes),
  });

  framer.push(encode('x'.repeat(40)));
  assert.equal(overflows.length, 1);

  // The newline ends the refused frame; the frame after it is valid and must still arrive.
  framer.push(encode('\n{"n":1}\n'));
  assert.equal(overflows.length, 1);
  assert.deepEqual(seen.frames, [{ n: 1 }]);
});

test('a single oversized frame with a boundary does not discard the frames after it', () => {
  const overflows: number[] = [];
  const { framer, seen } = createFramer({
    maxBytes: 32,
    onOverflow: (pendingBytes) => overflows.push(pendingBytes),
  });

  framer.push(encode(`${'x'.repeat(40)}\n{"n":1}\n`));
  assert.equal(overflows.length, 1);
  assert.deepEqual(seen.frames, [{ n: 1 }]);
});

test('a frame exactly at the limit is accepted', () => {
  const line = '{"n":1}';
  const { framer, seen } = createFramer({ maxBytes: line.length });
  framer.push(encode(`${line}\n`));
  assert.deepEqual(seen.frames, [{ n: 1 }]);
  assert.equal(framer.overflowCount, 0);
});

test('reset drops a partial frame and starts a new one', () => {
  const { framer, seen } = createFramer();
  framer.push(encode('{"id":"dead"'));
  framer.reset();
  assert.equal(framer.pendingLength, 0);

  framer.push(encode('{"id":"live"}\n'));
  assert.deepEqual(seen.frames, [{ id: 'live' }]);
});
