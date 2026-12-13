/**
 * Tests for the write-back gate.
 *
 * The important cases are the permissive ones. A gate that blocks a copy because a helper process was
 * slow converts an optional accelerator into a hard dependency, and the user has no way to get their
 * SQL back - so every failure path is asserted to allow the copy.
 *
 * Run with: node --test src/sql/validateWriteback.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { checkWriteback, type WritebackGate } from './validateWriteback.ts';
import type { Diagnostic, ValidateResult } from '../analyzer/protocol.ts';

const SQL = "INSERT INTO public.orders (id) VALUES (1);";

/** A gate that answers a fixed result and records what it was asked. */
function gateReturning(result: ValidateResult): WritebackGate & { calls: { text: string; dialect: string }[] } {
  const calls: { text: string; dialect: string }[] = [];
  return {
    available: true,
    calls,
    validate: async (text, dialect) => {
      calls.push({ text, dialect });
      return result;
    },
  };
}

function diagnostic(overrides: Partial<Diagnostic> = {}): Diagnostic {
  return {
    severity: 'error',
    code: 'PARSE_ERROR',
    message: 'unexpected token near INVALID',
    range: { start: { line: 2, character: 4 }, end: { line: 2, character: 11 } },
    ...overrides,
  };
}

test('no analyzer at all allows the copy and says it did not check', async () => {
  const verdict = await checkWriteback({ sql: SQL, dialect: 'pgsql', gate: undefined });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.skipped, true);
  assert.equal(verdict.message, undefined);
});

test('an unavailable analyzer allows the copy', async () => {
  let asked = 0;
  const gate: WritebackGate = {
    available: false,
    validate: async () => {
      asked++;
      return { valid: false, diagnostics: [diagnostic()] };
    },
  };
  const verdict = await checkWriteback({ sql: SQL, dialect: 'pgsql', gate });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.skipped, true);
  assert.equal(asked, 0);
});

test('an unknown dialect allows the copy without asking', async () => {
  let asked = 0;
  const gate: WritebackGate = {
    available: true,
    validate: async () => {
      asked++;
      return { valid: false, diagnostics: [diagnostic()] };
    },
  };
  const verdict = await checkWriteback({ sql: SQL, dialect: undefined, gate });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.skipped, true);
  assert.equal(asked, 0);
});

test('a valid statement is allowed and the dialect reaches the analyzer', async () => {
  const gate = gateReturning({ valid: true, diagnostics: [] });
  const verdict = await checkWriteback({ sql: SQL, dialect: 'stasql', gate });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.skipped, false);
  assert.deepEqual(gate.calls, [{ text: SQL, dialect: 'stasql' }]);
});

test('a syntax error blocks the copy and names the line in the message', async () => {
  const gate = gateReturning({ valid: false, diagnostics: [diagnostic()] });
  const verdict = await checkWriteback({ sql: SQL, dialect: 'pgsql', gate });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.skipped, false);
  assert.equal(verdict.diagnostics?.length, 1);
  // The protocol counts lines from zero; a person counts from one.
  assert.match(verdict.message ?? '', /Line 3/);
  assert.match(verdict.message ?? '', /unexpected token near INVALID/);
});

test('warnings alone do not block a statement the analyzer considers valid', async () => {
  const gate = gateReturning({
    valid: true,
    diagnostics: [diagnostic({ severity: 'warning', code: 'UNKNOWN_TABLE' })],
  });
  const verdict = await checkWriteback({ sql: SQL, dialect: 'pgsql', gate });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.skipped, false);
});

test('a statement the analyzer calls invalid blocks even when it only sent warnings', async () => {
  const gate = gateReturning({
    valid: false,
    diagnostics: [diagnostic({ severity: 'warning', code: 'UNKNOWN_TABLE', message: 'unknown table t' })],
  });
  const verdict = await checkWriteback({ sql: SQL, dialect: 'pgsql', gate });
  assert.equal(verdict.allowed, false);
  assert.match(verdict.message ?? '', /unknown table t/);
});

test('a rejected statement with no diagnostics still blocks with a message', async () => {
  const gate = gateReturning({ valid: false, diagnostics: [] });
  const verdict = await checkWriteback({ sql: SQL, dialect: 'pgsql', gate });
  assert.equal(verdict.allowed, false);
  assert.equal((verdict.message ?? '').length > 0, true);
});

test('a throwing analyzer fails open', async () => {
  const gate: WritebackGate = {
    available: true,
    validate: async () => {
      throw new Error('the process died');
    },
  };
  const verdict = await checkWriteback({ sql: SQL, dialect: 'pgsql', gate });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.skipped, true);
});

test('an analyzer that does not answer in time fails open', async () => {
  const gate: WritebackGate = {
    available: true,
    validate: () => new Promise<ValidateResult>(() => undefined),
  };
  const verdict = await checkWriteback({ sql: SQL, dialect: 'pgsql', gate, timeoutMs: 20 });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.skipped, true);
});
