/**
 * Tests for cleaning up a configured JDK location.
 *
 * Written after a bug where a Java home pasted with its quotes and a trailing separator produced a path
 * that named nothing: the lookup failed with a spawn error that never mentioned the shape of the value,
 * and the user had no reason to suspect the settings field they had just filled in.
 *
 * Run with: node --test src/bridge/JavaHome.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { javaExecutable, normalizeJavaHome, parseJavaVersion } from './JavaHome.ts';

const javaBinary = process.platform === 'win32' ? 'java.exe' : 'java';

test('a plain home directory is left alone', () => {
  assert.equal(normalizeJavaHome('/opt/jdk-21'), '/opt/jdk-21');
});

test('surrounding whitespace is dropped', () => {
  assert.equal(normalizeJavaHome('  C:\\Java\\jdk-21  '), 'C:\\Java\\jdk-21');
});

test('a matching pair of quotes is dropped', () => {
  assert.equal(normalizeJavaHome('"C:\\Program Files\\Java\\jdk-21"'), 'C:\\Program Files\\Java\\jdk-21');
  assert.equal(normalizeJavaHome("'/opt/jdk-21'"), '/opt/jdk-21');
});

test('quotes and a trailing separator together are dropped', () => {
  // The shape a path copied from a shell prompt has.
  assert.equal(normalizeJavaHome('"C:\\Program Files\\Java\\jdk-21\\"'), 'C:\\Program Files\\Java\\jdk-21');
});

test('trailing separators are dropped, whichever way they lean', () => {
  assert.equal(normalizeJavaHome('/opt/jdk-21/'), '/opt/jdk-21');
  assert.equal(normalizeJavaHome('/opt/jdk-21///'), '/opt/jdk-21');
  assert.equal(normalizeJavaHome('C:\\Java\\jdk-21\\'), 'C:\\Java\\jdk-21');
  assert.equal(normalizeJavaHome('C:\\Java\\jdk-21\\\\'), 'C:\\Java\\jdk-21');
});

test('a bare drive root keeps its separator, or it stops being absolute', () => {
  assert.equal(normalizeJavaHome('C:\\'), 'C:\\');
  assert.equal(normalizeJavaHome('C:/'), 'C:/');
});

test('a lone tilde expands to the home directory', () => {
  assert.equal(normalizeJavaHome('~'), homedir());
});

test('a tilde-prefixed path expands, with either separator', () => {
  assert.equal(normalizeJavaHome('~/jdk-21'), join(homedir(), 'jdk-21'));
  assert.equal(normalizeJavaHome('~\\jdk-21'), join(homedir(), 'jdk-21'));
});

test('quotes around a tilde path are dropped before expanding', () => {
  assert.equal(normalizeJavaHome('"~/jdk-21"'), join(homedir(), 'jdk-21'));
});

test('empty and whitespace-only values stay empty', () => {
  assert.equal(normalizeJavaHome(''), '');
  assert.equal(normalizeJavaHome('   '), '');
});

test('the executable is built under bin', () => {
  assert.equal(javaExecutable('/opt/jdk-21'), join('/opt/jdk-21', 'bin', javaBinary));
});

test('a quoted home still produces a usable executable path', () => {
  assert.equal(
    javaExecutable('"C:\\Program Files\\Java\\jdk-21\\"'),
    join('C:\\Program Files\\Java\\jdk-21', 'bin', javaBinary),
  );
});

test('a path that already names the binary is accepted as it is', () => {
  assert.equal(javaExecutable('/opt/jdk-21/bin/java'), '/opt/jdk-21/bin/java');
  assert.equal(javaExecutable('C:\\Java\\jdk-21\\bin\\java.exe'), 'C:\\Java\\jdk-21\\bin\\java.exe');
});

test('an empty home falls back to whatever is on PATH', () => {
  assert.equal(javaExecutable(''), javaBinary);
});

test('Java 8 keeps its leading 1 in the reported string but is major 8', () => {
  assert.deepEqual(parseJavaVersion('java version "1.8.0_392"'), { major: 8, version: '1.8.0_392' });
});

test('a modern JDK on stderr is parsed', () => {
  assert.deepEqual(parseJavaVersion('openjdk version "21.0.11" 2026-04-21'), {
    major: 21,
    version: '21.0.11',
  });
});

test('the --version form without quotes is parsed', () => {
  assert.deepEqual(parseJavaVersion('openjdk 21.0.11 2026-04-21\nOpenJDK Runtime Environment'), {
    major: 21,
    version: '21.0.11',
  });
});

test('output that contains no version yields nothing rather than a wrong answer', () => {
  assert.equal(parseJavaVersion('java: not found'), undefined);
  assert.equal(parseJavaVersion(''), undefined);
});
