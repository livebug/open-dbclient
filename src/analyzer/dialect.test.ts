/**
 * Tests for the dialect rules: product name mapping, the `-- @dialect` directive, and their priority.
 *
 * The `undefined` cases are the ones worth pinning: an unknown dialect must switch diagnostics off
 * rather than fall back to a default, because a guessed dialect reports syntax the user never wrote.
 *
 * Run with: node --test src/analyzer/dialect.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ANALYZER_DIALECTS,
  dialectForProduct,
  dialectForScript,
  isAnalyzerDialect,
  parseDialectDirective,
} from './dialect.ts';

test('the three dialects the analyzer is built with are the known ones', () => {
  assert.deepEqual([...ANALYZER_DIALECTS], ['hive', 'stasql', 'pgsql']);
  assert.equal(isAnalyzerDialect('hive'), true);
  assert.equal(isAnalyzerDialect('Hive'), false);
  assert.equal(isAnalyzerDialect('oracle'), false);
  assert.equal(isAnalyzerDialect(undefined), false);
});

test('a driver product name maps onto its dialect', () => {
  assert.equal(dialectForProduct('Hive'), 'hive');
  assert.equal(dialectForProduct('Apache Hive'), 'hive');
  assert.equal(dialectForProduct('Spark SQL'), 'hive');
  assert.equal(dialectForProduct('StaSQL'), 'stasql');
  assert.equal(dialectForProduct('Transwarp Inceptor'), 'stasql');
  assert.equal(dialectForProduct('PostgreSQL'), 'pgsql');
  assert.equal(dialectForProduct('openGauss'), 'pgsql');
});

test('the match ignores case and surrounding space', () => {
  assert.equal(dialectForProduct('  postgresql  '), 'pgsql');
  assert.equal(dialectForProduct('POSTGRESQL'), 'pgsql');
});

test('an unknown product has no dialect', () => {
  assert.equal(dialectForProduct('Oracle'), undefined);
  assert.equal(dialectForProduct('SQLite'), undefined);
  assert.equal(dialectForProduct(''), undefined);
  assert.equal(dialectForProduct(undefined), undefined);
});

test('the directive is read in both spellings', () => {
  assert.equal(parseDialectDirective('-- @dialect: stasql\nSELECT 1'), 'stasql');
  assert.equal(parseDialectDirective('-- @dialect hive\nSELECT 1'), 'hive');
  assert.equal(parseDialectDirective('-- @dialect:   PgSQL   '), 'pgsql');
});

test('a directive below other lines still counts, and a CRLF file still parses', () => {
  assert.equal(parseDialectDirective('-- a comment\r\nSELECT 1;\r\n-- @dialect: hive\r\n'), 'hive');
});

test('an unknown directive name is not a dialect', () => {
  assert.equal(parseDialectDirective('-- @dialect: oracle\nSELECT 1'), undefined);
  assert.equal(parseDialectDirective('-- @dialect stasql-ish'), undefined);
});

test('a script without the directive has no dialect from it', () => {
  assert.equal(parseDialectDirective('SELECT 1'), undefined);
  assert.equal(parseDialectDirective('-- @connection: prod\nSELECT 1'), undefined);
  assert.equal(parseDialectDirective(undefined), undefined);
});

test('the directive wins over the connection product', () => {
  assert.equal(dialectForScript('-- @dialect: hive\nSELECT 1', 'PostgreSQL'), 'hive');
});

test('the product is the fallback when no directive is present', () => {
  assert.equal(dialectForScript('SELECT 1', 'PostgreSQL'), 'pgsql');
});

test('neither input yielding a dialect yields none at all', () => {
  assert.equal(dialectForScript('SELECT 1', 'Oracle'), undefined);
  assert.equal(dialectForScript('SELECT 1'), undefined);
  assert.equal(dialectForScript(undefined, undefined), undefined);
});
