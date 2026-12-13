/**
 * Shared plumbing for the tests that spawn the fake analyzer.
 *
 * The fake is a real child process, so these helpers exist to keep its lifecycle out of every test:
 * one way to start it, one way to wait for a state, and one place that fails loudly if the fixture
 * script has been moved.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { AnalyzerProcess, type AnalyzerProcessOptions, type AnalyzerProcessState } from '../AnalyzerProcess.ts';

/** Resolved from the package root, because `npm run test:unit` runs there. */
export const FAKE_ANALYZER_SCRIPT = join(process.cwd(), 'src', 'analyzer', 'testdata', 'fake-analyzer.mjs');

export type FakeAnalyzerMode = 'normal' | 'silent' | 'garbage' | 'crash-on-ping' | 'ignore-shutdown';

/**
 * Starts the fake under a real child process.
 *
 * `process.execPath` is used as the "binary": the protocol is what is under test, not the executable
 * lookup, and that is covered separately by `resolveAnalyzerBinary`'s tests.
 */
export function startFakeAnalyzer(
  mode: FakeAnalyzerMode,
  options: Partial<AnalyzerProcessOptions> = {},
): AnalyzerProcess {
  if (!existsSync(FAKE_ANALYZER_SCRIPT)) {
    throw new Error(
      `The fake analyzer is missing at ${FAKE_ANALYZER_SCRIPT}. The tests must run from the package root.`,
    );
  }
  return new AnalyzerProcess({
    binaryPath: process.execPath,
    args: [FAKE_ANALYZER_SCRIPT, mode],
    // No automatic restarts unless a test asks for them: a fixture that exits must not leave a
    // background process racing the assertions.
    maxRestarts: 0,
    restartDelayMs: 20,
    ...options,
  });
}

/** Waits for a state the process reaches on its own, or fails with the state it actually reached. */
export async function waitForState(
  process: AnalyzerProcess,
  expected: AnalyzerProcessState,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (process.currentState === expected) {
      return;
    }
    await delay(20);
  }
  throw new Error(`The analyzer did not reach state '${expected}'; it is '${process.currentState}'.`);
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
