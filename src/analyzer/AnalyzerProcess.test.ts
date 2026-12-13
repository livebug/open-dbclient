/**
 * Tests for the analyzer process: binary discovery, spawning, the disabled state, and stopping.
 *
 * Every spawn here is a real child process running the fake in `testdata/`. That is deliberate: the
 * failure modes this class exists for - a binary that is not there, a pipe that breaks, a process that
 * ignores `system.shutdown` - are all in the process boundary and do not exist in a mock.
 *
 * Run with: node --test src/analyzer/AnalyzerProcess.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { AnalyzerError, AnalyzerProcess, resolveAnalyzerBinary } from './AnalyzerProcess.ts';
import { startFakeAnalyzer, waitForState } from './testdata/fakeAnalyzer.ts';

test('with no binary the process is disabled rather than broken', async () => {
  const analyzer = new AnalyzerProcess({ binaryPath: undefined });
  assert.equal(analyzer.currentState, 'disabled');
  assert.equal(analyzer.isAvailable, false);
  assert.equal(analyzer.isReady, false);
  assert.match(analyzer.reason ?? '', /no sql-analyzer binary/);

  await assert.rejects(analyzer.ensureStarted(), (error: unknown) => {
    return error instanceof AnalyzerError && error.code === 'UNAVAILABLE';
  });
  assert.throws(() => analyzer.writeLine('{}'), AnalyzerError);

  // Stopping and disposing must be harmless: this is the state every existing install starts in.
  await analyzer.stop();
  analyzer.dispose();
  assert.equal(analyzer.currentState, 'disabled');
});

test('a binary path that does not exist is disabled, not an error at activation', () => {
  const analyzer = new AnalyzerProcess({ binaryPath: join(process.cwd(), 'no-such-analyzer.exe') });
  assert.equal(analyzer.currentState, 'disabled');
  assert.equal(analyzer.isAvailable, false);
  analyzer.dispose();
});

test('a configured path wins over the bundled one', () => {
  const configured = join('C:', 'tools', 'sql-analyzer.exe');
  const found = resolveAnalyzerBinary({
    configuredPath: configured,
    extensionPath: join('C:', 'ext'),
    platform: 'win32',
    arch: 'x64',
    fileExists: (path) => path === configured,
  });
  assert.equal(found, configured);
});

test('a configured path that is not there falls back to the bundle', () => {
  const bundled = join('C:', 'ext', 'resources', 'bin', 'win32-x64', 'sql-analyzer.exe');
  const found = resolveAnalyzerBinary({
    configuredPath: join('C:', 'tools', 'missing.exe'),
    extensionPath: join('C:', 'ext'),
    platform: 'win32',
    arch: 'x64',
    fileExists: (path) => path === bundled,
  });
  assert.equal(found, bundled);
});

test('the bundled path carries the platform, and the .exe suffix only on Windows', () => {
  const linuxBundle = join('/opt/ext', 'resources', 'bin', 'linux-x64', 'sql-analyzer');
  const unixBundle = resolveAnalyzerBinary({
    extensionPath: '/opt/ext',
    platform: 'linux',
    arch: 'x64',
    fileExists: (path) => path === linuxBundle,
  });
  assert.equal(unixBundle, linuxBundle);

  // A development checkout has no per-platform directory; the flat layout is accepted for it.
  const flatBundle = join('/opt/ext', 'resources', 'bin', 'sql-analyzer');
  const flat = resolveAnalyzerBinary({
    extensionPath: '/opt/ext',
    platform: 'linux',
    arch: 'x64',
    fileExists: (path) => path === flatBundle,
  });
  assert.equal(flat, flatBundle);
});

test('nothing installed means no path at all', () => {
  const found = resolveAnalyzerBinary({
    extensionPath: '/opt/ext',
    platform: 'linux',
    arch: 'x64',
    fileExists: () => false,
  });
  assert.equal(found, undefined);
});

test('spawning the fake reaches ready, and stopping reaches stopped', async () => {
  const analyzer = startFakeAnalyzer('normal');
  try {
    assert.equal(analyzer.currentState, 'stopped');
    await analyzer.ensureStarted();
    assert.equal(analyzer.isReady, true);
    assert.equal(analyzer.isAvailable, true);

    await analyzer.stop();
    assert.equal(analyzer.currentState, 'stopped');
  } finally {
    analyzer.dispose();
  }
});

test('stopping a process that was never started is harmless', async () => {
  const analyzer = startFakeAnalyzer('normal');
  try {
    await analyzer.stop();
    assert.equal(analyzer.currentState, 'stopped');
  } finally {
    analyzer.dispose();
  }
});

test('a process that ignores the shutdown request is terminated', async () => {
  const analyzer = startFakeAnalyzer('ignore-shutdown');
  try {
    await analyzer.ensureStarted();
    await analyzer.stop();
    assert.equal(analyzer.currentState, 'stopped');
  } finally {
    analyzer.dispose();
  }
});

test('an exit during a restart budget ends in failed, not in a hang', async () => {
  // The fixture dies on its first ping; the restart re-spawns it, and without that it would sit in
  // 'ready' forever. This pins the transition the client relies on to fail its pending requests.
  const analyzer = startFakeAnalyzer('crash-on-ping', { maxRestarts: 1, restartDelayMs: 20 });
  try {
    await analyzer.ensureStarted();
    const failure = new Promise<string>((resolve) => {
      const subscription = analyzer.onDidChangeState((state) => {
        if (state === 'failed') {
          subscription.dispose();
          resolve(state);
        }
      });
    });
    // The fake exits when it receives anything, so asking it for a frame is enough.
    analyzer.writeLine(JSON.stringify({ id: '1', method: 'system.ping', params: {} }));
    assert.equal(await failure, 'failed');
    await waitForState(analyzer, 'ready');
  } finally {
    analyzer.dispose();
    await analyzer.stop();
  }
});
