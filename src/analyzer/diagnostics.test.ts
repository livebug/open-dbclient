/**
 * Tests for the rules behind the Problems panel: what gets analysed, how a diagnostic is translated,
 * and how repeated edits collapse into one pass.
 *
 * The adapter itself (`diagnosticsController.ts`) needs `vscode` and is exercised in the IDE; these
 * rules are the part that must be right in every environment, so they are kept importable under plain
 * Node.
 *
 * Run with: node --test src/analyzer/diagnostics.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_ANALYZED_CHARACTERS,
  createDebouncer,
  mapDiagnostics,
  shouldAnalyze,
  type TimerApi,
} from './diagnostics.ts';
import type { Diagnostic } from './protocol.ts';

function diagnostic(overrides: Partial<Diagnostic> = {}): Diagnostic {
  return {
    severity: 'error',
    code: 'PARSE_ERROR',
    message: 'unexpected token',
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// severity
// ---------------------------------------------------------------------------

test('the four analyzer severities land on their VS Code counterparts', () => {
  const mapped = mapDiagnostics(
    [
      diagnostic({ severity: 'error' }),
      diagnostic({ severity: 'warning' }),
      diagnostic({ severity: 'info' }),
      diagnostic({ severity: 'hint' }),
    ],
    'SELECT 1',
  );
  assert.deepEqual(
    mapped.map((entry) => entry.severity),
    ['error', 'warning', 'information', 'hint'],
  );
});

test('an unknown or missing severity becomes a warning, never an error', () => {
  const mapped = mapDiagnostics(
    [
      diagnostic({ severity: 'fatal' as Diagnostic['severity'] }),
      diagnostic({ severity: undefined as unknown as Diagnostic['severity'] }),
      diagnostic({ severity: 'WARNING' as Diagnostic['severity'] }),
    ],
    'SELECT 1',
  );
  assert.deepEqual(
    mapped.map((entry) => entry.severity),
    ['warning', 'warning', 'warning'],
  );
});

// ---------------------------------------------------------------------------
// empty and malformed
// ---------------------------------------------------------------------------

test('no diagnostics maps to no diagnostics', () => {
  assert.deepEqual(mapDiagnostics([], 'SELECT 1'), []);
  assert.deepEqual(mapDiagnostics(undefined, 'SELECT 1'), []);
});

test('a diagnostic with no range is dropped rather than placed at 1:1', () => {
  const mapped = mapDiagnostics(
    [
      diagnostic({ range: undefined as unknown as Diagnostic['range'] }),
      diagnostic({ message: 'second' }),
    ],
    'SELECT 1',
  );
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].message, 'second');
});

test('a missing message falls back to the code, and a missing code to a placeholder', () => {
  const mapped = mapDiagnostics(
    [
      diagnostic({ message: '   ', code: 'PARSE_ERROR' }),
      diagnostic({ message: '', code: '' }),
    ],
    'SELECT 1',
  );
  assert.equal(mapped[0].message, 'PARSE_ERROR');
  assert.equal(mapped[1].message, 'SQL problem');
  assert.equal(mapped[1].code, 'SQL');
});

// ---------------------------------------------------------------------------
// ranges
// ---------------------------------------------------------------------------

test('a range inside the text is passed through unchanged', () => {
  const mapped = mapDiagnostics(
    [diagnostic({ range: { start: { line: 1, character: 4 }, end: { line: 1, character: 9 } } })],
    'SELECT 1;\nSELECT 2;',
  );
  assert.deepEqual(mapped[0].start, { line: 1, character: 4 });
  assert.deepEqual(mapped[0].end, { line: 1, character: 9 });
});

test('a character past the end of its line is clamped to the line', () => {
  const mapped = mapDiagnostics(
    [diagnostic({ range: { start: { line: 0, character: 3 }, end: { line: 0, character: 99 } } })],
    'SELECT 1',
  );
  assert.deepEqual(mapped[0].end, { line: 0, character: 8 });
});

test('a line past the end of the document is clamped to the last position', () => {
  const mapped = mapDiagnostics(
    [diagnostic({ range: { start: { line: 9, character: 4 }, end: { line: 12, character: 7 } } })],
    'SELECT 1;\nSELECT 2',
  );
  assert.deepEqual(mapped[0].start, { line: 1, character: 8 });
  assert.deepEqual(mapped[0].end, { line: 1, character: 8 });
});

test('a negative position becomes the start of the document', () => {
  const mapped = mapDiagnostics(
    [diagnostic({ range: { start: { line: -2, character: -5 }, end: { line: 0, character: 6 } } })],
    'SELECT 1',
  );
  assert.deepEqual(mapped[0].start, { line: 0, character: 0 });
  assert.deepEqual(mapped[0].end, { line: 0, character: 6 });
});

test('a range whose end is before its start is collapsed onto the start', () => {
  const mapped = mapDiagnostics(
    [diagnostic({ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 2 } } })],
    'SELECT 1',
  );
  assert.deepEqual(mapped[0].end, { line: 0, character: 6 });
});

test('the CR of a CRLF line is not counted as a character', () => {
  const mapped = mapDiagnostics(
    [diagnostic({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 99 } } })],
    'SELECT 1\r\nSELECT 2',
  );
  assert.deepEqual(mapped[0].end, { line: 0, character: 8 });
});

test('a fractional or non-finite position is truncated, and a non-finite one falls back to zero', () => {
  const mapped = mapDiagnostics(
    [
      diagnostic({ range: { start: { line: 0, character: 2.9 }, end: { line: 0, character: Number.NaN } } }),
    ],
    'SELECT 1',
  );
  assert.deepEqual(mapped[0].start, { line: 0, character: 2 });
  assert.deepEqual(mapped[0].end, { line: 0, character: 2 });
});

// ---------------------------------------------------------------------------
// shouldAnalyze
// ---------------------------------------------------------------------------

const ANALYSABLE = {
  languageId: 'sql',
  scheme: 'file',
  initialized: true,
  dialect: 'pgsql' as string | undefined,
  textLength: 1_000,
};

test('a bounded SQL file with a known dialect is analysed', () => {
  assert.deepEqual(shouldAnalyze(ANALYSABLE), { analyze: true });
});

test('each precondition has its own skip reason', () => {
  assert.deepEqual(shouldAnalyze({ ...ANALYSABLE, languageId: 'plaintext' }), {
    analyze: false,
    reason: 'not-sql',
  });
  assert.deepEqual(shouldAnalyze({ ...ANALYSABLE, scheme: 'untitled' }), {
    analyze: false,
    reason: 'not-file',
  });
  assert.deepEqual(shouldAnalyze({ ...ANALYSABLE, initialized: false }), {
    analyze: false,
    reason: 'not-ready',
  });
  assert.deepEqual(shouldAnalyze({ ...ANALYSABLE, dialect: undefined }), {
    analyze: false,
    reason: 'no-dialect',
  });
  assert.deepEqual(shouldAnalyze({ ...ANALYSABLE, textLength: MAX_ANALYZED_CHARACTERS + 1 }), {
    analyze: false,
    reason: 'too-large',
  });
});

test('a document exactly at the size ceiling is still analysed', () => {
  assert.deepEqual(shouldAnalyze({ ...ANALYSABLE, textLength: MAX_ANALYZED_CHARACTERS }), {
    analyze: true,
  });
});

test('the language is checked before the scheme, so a non-SQL document has one reason', () => {
  assert.deepEqual(shouldAnalyze({ ...ANALYSABLE, languageId: 'markdown', scheme: 'untitled' }), {
    analyze: false,
    reason: 'not-sql',
  });
});

// ---------------------------------------------------------------------------
// debounce
// ---------------------------------------------------------------------------

/** A timer queue driven by the test, so the debounce is asserted without waiting. */
function fakeTimers(): { timers: TimerApi; deliver: () => number; pending: () => number } {
  let nextId = 1;
  const queue = new Map<number, () => void>();
  return {
    timers: {
      setTimeout: (callback) => {
        const id = nextId++;
        queue.set(id, callback);
        return id;
      },
      clearTimeout: (handle) => {
        queue.delete(handle as number);
      },
    },
    deliver: () => {
      const callbacks = [...queue.values()];
      queue.clear();
      for (const callback of callbacks) {
        callback();
      }
      return callbacks.length;
    },
    pending: () => queue.size,
  };
}

test('rapid edits collapse into one run, using the newest callback', () => {
  const { timers, deliver, pending } = fakeTimers();
  const debouncer = createDebouncer(300, timers);
  const ran: string[] = [];

  debouncer.schedule(() => ran.push('first'));
  debouncer.schedule(() => ran.push('second'));
  debouncer.schedule(() => ran.push('third'));

  assert.equal(pending(), 1);
  assert.equal(deliver(), 1);
  assert.deepEqual(ran, ['third']);
});

test('a cancelled debounce never runs', () => {
  const { timers, deliver } = fakeTimers();
  const debouncer = createDebouncer(300, timers);
  let ran = 0;

  debouncer.schedule(() => ran++);
  debouncer.cancel();
  deliver();

  assert.equal(ran, 0);
});

test('a schedule after the run starts a new one', () => {
  const { timers, deliver } = fakeTimers();
  const debouncer = createDebouncer(300, timers);
  const ran: string[] = [];

  debouncer.schedule(() => ran.push('first'));
  deliver();
  debouncer.schedule(() => ran.push('second'));
  deliver();

  assert.deepEqual(ran, ['first', 'second']);
});
