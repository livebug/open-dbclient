import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatCompletionComment, inlineComment, MAX_COMMENT_LENGTH } from './completionComment.ts';

test('a remark becomes a single-line block comment', () => {
  assert.equal(formatCompletionComment('客户编号'), '/* 客户编号 */');
});

test('newlines and runs of whitespace are flattened', () => {
  assert.equal(formatCompletionComment('line one\nline\ttwo'), '/* line one line two */');
});

test('an embedded comment terminator cannot close the generated comment early', () => {
  assert.equal(formatCompletionComment('a */ b'), '/* a * / b */');
});

test('an empty or missing remark produces no comment', () => {
  assert.equal(formatCompletionComment(undefined), undefined);
  assert.equal(formatCompletionComment('   \n '), undefined);
});

test('a very long remark is clipped with an ellipsis', () => {
  const formatted = formatCompletionComment('x'.repeat(MAX_COMMENT_LENGTH * 2));
  assert.ok(formatted !== undefined);
  assert.ok(formatted.length <= MAX_COMMENT_LENGTH + '/*  */'.length);
  assert.ok(formatted.endsWith(' */'));
});

test('the inline description is flattened and shortened', () => {
  assert.equal(inlineComment('客户编号'), '客户编号');
  assert.equal(inlineComment('a\nb'), 'a b');
  assert.ok((inlineComment('x'.repeat(100), 10) ?? '').length <= 10);
  assert.equal(inlineComment(undefined), undefined);
});
