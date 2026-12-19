import test from 'node:test';
import assert from 'node:assert/strict';

import { parseMavenSha1 } from './checksum.ts';

test('a plain 40-character digest is parsed and lower-cased', () => {
  const digest = 'A'.repeat(40);
  assert.equal(parseMavenSha1(digest), 'a'.repeat(40));
});

test('whitespace and a trailing artifact name are tolerated', () => {
  const digest = '0123456789abcdef0123456789abcdef01234567';
  assert.equal(parseMavenSha1(`  ${digest}  foo-1.0.jar\n`), digest);
});

test('a truncated or non-hex value is rejected rather than ignored', () => {
  assert.equal(parseMavenSha1('abc'), undefined);
  assert.equal(parseMavenSha1('z'.repeat(40)), undefined);
  assert.equal(parseMavenSha1('e'.repeat(41)), undefined);
});
