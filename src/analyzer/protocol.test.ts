/**
 * Tests for the analyzer protocol constants.
 *
 * `scripts/check-contracts.mjs` is what pins these values to `contracts/analyzer.json`; these tests
 * cover the part a set comparison cannot see - that the names the client actually uses are spelled as
 * the wire protocol spells them.
 *
 * Run with: node --test src/analyzer/protocol.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { ErrorCodes, Events, Methods, PROTOCOL_VERSION } from './protocol.ts';

test('the protocol version is the one the contract declares', () => {
  assert.equal(PROTOCOL_VERSION, 1);
});

test('every method is namespaced', () => {
  for (const [key, value] of Object.entries(Methods)) {
    assert.match(value, /^[a-z]+\.[a-zA-Z]+$/, `Methods.${key} is '${value}'`);
  }
});

test('the methods the client sends are spelled as the server expects', () => {
  assert.equal(Methods.ping, 'system.ping');
  assert.equal(Methods.info, 'system.info');
  assert.equal(Methods.shutdown, 'system.shutdown');
  assert.equal(Methods.initialize, 'analyzer.initialize');
  assert.equal(Methods.analyze, 'analyzer.analyze');
  assert.equal(Methods.validate, 'analyzer.validate');
  assert.equal(Methods.split, 'analyzer.split');
});

test('events are bare names, not bridge-style dotted ones', () => {
  assert.deepEqual(Object.values(Events).sort(), ['diagnostics', 'log', 'progress', 'ready']);
});

test('the codes added for the serve mode are present', () => {
  assert.equal(ErrorCodes.unknownMethod, 'UNKNOWN_METHOD');
  assert.equal(ErrorCodes.badRequest, 'BAD_REQUEST');
  assert.equal(ErrorCodes.timeout, 'TIMEOUT');
  assert.equal(ErrorCodes.unknownDialect, 'UNKNOWN_DIALECT');
  assert.equal(ErrorCodes.protocolMismatch, 'PROTOCOL_MISMATCH');
});
