/**
 * Tests for remapping remembered identity columns onto a result's column order.
 *
 * Run with: node --test src/features/result-writeback/identity.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { remapIdentity } from './identity.ts';

const columns = [{ name: 'id' }, { name: 'Name' }, { name: 'ORDER_NO' }];

test('maps remembered names onto the current column order', () => {
  assert.deepEqual(remapIdentity(['id'], columns), [0]);
  assert.deepEqual(remapIdentity(['ORDER_NO', 'id'], columns), [2, 0]);
});

test('matches names case-insensitively', () => {
  assert.deepEqual(remapIdentity(['name'], columns), [1]);
  assert.deepEqual(remapIdentity(['ID'], columns), [0]);
  assert.deepEqual(remapIdentity(['order_no', 'NAME'], columns), [2, 1]);
});

test('a missing column invalidates the whole answer instead of yielding a partial one', () => {
  assert.equal(remapIdentity(['id', 'deleted_at'], columns), undefined);
  assert.equal(remapIdentity(['nope'], columns), undefined);
});

test('an empty remembered list maps to no columns', () => {
  assert.deepEqual(remapIdentity([], columns), []);
});

test('a result with no columns cannot identify a row', () => {
  assert.equal(remapIdentity(['id'], []), undefined);
});

test('a repeated column name resolves to its first position', () => {
  assert.deepEqual(remapIdentity(['id'], [{ name: 'id' }, { name: 'id' }]), [0]);
});
