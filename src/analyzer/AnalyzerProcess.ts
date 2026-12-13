import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { NdjsonFramer } from '../bridge/NdjsonFramer.ts';
import { Methods } from './protocol.ts';

/** What the process is doing. `disabled` is the degraded state: no binary, so no process at all. */
export type AnalyzerProcessState = 'disabled' | 'stopped' | 'starting' | 'ready' | 'stopping' | 'failed';

/**
 * Where the analyzer's diagnostics go.
 *
 * Injected rather than imported: `src/util/logger.ts` imports `vscode` at module scope, and importing
 * it here would make every unit test that touches this class need the extension host. The extension
 * passes its own logger in; tests and `validateWriteback` use the silent one.
 */
export interface AnalyzerLogger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

/** Discards everything. The default, so a missing logger never becomes a crash. */
export const silentAnalyzerLogger: AnalyzerLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** A listener handle with the same shape as `vscode.Disposable`, without importing it. */
export interface AnalyzerDisposable {
  dispose(): void;
}

/** A failure the analyzer - or the client on its behalf - reported. */
export class AnalyzerError extends Error {
  /** One of `protocol.ts`'s `ErrorCodes`, or a client-local code such as `UNAVAILABLE`. */
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AnalyzerError';
    this.code = code;
  }
}

/** How long a graceful `system.shutdown` gets before the process is terminated. */
const SHUTDOWN_GRACE_MS = 2_000;

/** How long a terminated process gets to disappear. */
const TERMINATION_TIMEOUT_MS = 2_000;

/** Auto-restart attempts allowed after an unexpected exit. */
const MAX_AUTO_RESTARTS = 3;

/** Base delay between automatic restarts; multiplied by the attempt number. */
const AUTO_RESTART_DELAY_MS = 400;

/** How long a restarted process must stay up before its crashes stop counting against the budget. */
const STABLE_RUNTIME_MS = 10_000;

export interface AnalyzerProcessOptions {
  /**
   * Absolute path to the `sql-analyzer` binary, or undefined when none is installed.
   *
   * Undefined - and a path that does not exist - both end in state `disabled` rather than an error:
   * the analyzer is an optional accelerator, so a window without it must behave exactly as it does
   * today. Nothing in `activate` may reject because of it.
   */
  readonly binaryPath: string | undefined;
  /** Defaults to `['--mode', 'serve']`. Tests replace it to run a fixture. */
  readonly args?: readonly string[];
  readonly logger?: AnalyzerLogger;
  readonly maxRestarts?: number;
  readonly restartDelayMs?: number;
  /** Seam for tests; defaults to {@link existsSync}. */
  readonly fileExists?: (path: string) => boolean;
}

/** What {@link resolveAnalyzerBinary} needs. `exists` is injectable so the rule is testable on any OS. */
export interface AnalyzerBinarySearch {
  /** `open-dbclient.analyzer.path`, if the user set one. */
  readonly configuredPath?: string | undefined;
  /** The extension's install directory, where `resources/bin` lives. */
  readonly extensionPath: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly fileExists?: (path: string) => boolean;
}

/**
 * Finds the analyzer binary: the configured path first, the bundled one second.
 *
 * The bundled location is per platform and architecture (`resources/bin/win32-x64/sql-analyzer.exe`)
 * because a VSIX only ships the platform it was built for; a flat `resources/bin/sql-analyzer` is
 * accepted as well so a development checkout does not have to mimic the packaging layout.
 */
export function resolveAnalyzerBinary(search: AnalyzerBinarySearch): string | undefined {
  const exists = search.fileExists ?? existsSync;
  const platform = search.platform ?? process.platform;
  const arch = search.arch ?? process.arch;
  const executable = platform === 'win32' ? 'sql-analyzer.exe' : 'sql-analyzer';

  const configured = search.configuredPath?.trim();
  if (configured && exists(configured)) {
    return configured;
  }

  const candidates = [
    join(search.extensionPath, 'resources', 'bin', `${platform}-${arch}`, executable),
    join(search.extensionPath, 'resources', 'bin', executable),
  ];
  return candidates.find((candidate) => exists(candidate));
}

/**
 * Owns the `sql-analyzer --mode serve` child process.
 *
 * The process is started on first use and kept for the session, because starting one costs a process
 * launch and the whole point of the serve mode is to parse a keystroke's worth of SQL without paying
 * that again.
 *
 * Two properties are the reason this class is longer than a spawn call:
 *
 * - **One lifecycle transition at a time.** A stop in flight is awaited by `ensureStarted`, and every
 *   process handler is bound to the child it was registered on, so a late exit cannot tear down a
 *   process that replaced it.
 * - **Failing is a state, not a hang.** A spawn that cannot exec, a broken pipe, and a restart budget
 *   that has run out all end in `failed` immediately. Callers then read `isReady` and degrade, instead
 *   of waiting for a timeout that a user would experience as the extension hanging.
 */
export class AnalyzerProcess implements AnalyzerDisposable {
  private child: ChildProcessWithoutNullStreams | undefined;
  private framer: NdjsonFramer | undefined;
  private state: AnalyzerProcessState;
  private startPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private restartTimer: NodeJS.Timeout | undefined;
  private stableTimer: NodeJS.Timeout | undefined;
  private autoRestarts = 0;
  private intentionalStop = false;
  private disposed = false;
  private stderrBuffer = '';
  private readonly stderrTail: string[] = [];
  private readonly frameListeners = new Set<(frame: unknown, raw: string) => void>();
  private readonly malformedListeners = new Set<(raw: string, error: unknown) => void>();
  private readonly stateListeners = new Set<(state: AnalyzerProcessState) => void>();

  private readonly binaryPath: string | undefined;
  private readonly args: readonly string[];
  private readonly logger: AnalyzerLogger;
  private readonly maxRestarts: number;
  private readonly restartDelayMs: number;
  /** Why there is no process, when there is none. Part of the message a caller shows. */
  private readonly unavailableReason: string | undefined;

  constructor(options: AnalyzerProcessOptions) {
    this.logger = options.logger ?? silentAnalyzerLogger;
    this.maxRestarts = options.maxRestarts ?? MAX_AUTO_RESTARTS;
    this.restartDelayMs = options.restartDelayMs ?? AUTO_RESTART_DELAY_MS;
    this.args = options.args ?? ['--mode', 'serve'];

    const exists = options.fileExists ?? existsSync;
    const binaryPath = options.binaryPath;
    if (!binaryPath) {
      this.binaryPath = undefined;
      this.unavailableReason = 'no sql-analyzer binary was found';
      this.state = 'disabled';
      return;
    }
    if (!exists(binaryPath)) {
      this.binaryPath = undefined;
      this.unavailableReason = `the sql-analyzer binary is missing at '${binaryPath}'`;
      this.state = 'disabled';
      return;
    }
    this.binaryPath = binaryPath;
    this.state = 'stopped';
  }

  get currentState(): AnalyzerProcessState {
    return this.state;
  }

  /** True once a process exists and its pipes are usable. Says nothing about the handshake. */
  get isReady(): boolean {
    return this.state === 'ready';
  }

  /** False when no binary was found, which is the normal case for an offline install without the add-on. */
  get isAvailable(): boolean {
    return this.state !== 'disabled';
  }

  /** Why the analyzer is unavailable, for a message a user can act on. */
  get reason(): string | undefined {
    return this.unavailableReason;
  }

  onDidChangeState(listener: (state: AnalyzerProcessState) => void): AnalyzerDisposable {
    this.stateListeners.add(listener);
    return { dispose: () => this.stateListeners.delete(listener) };
  }

  /** Parsed NDJSON frames from stdout. */
  onFrame(listener: (frame: unknown, raw: string) => void): AnalyzerDisposable {
    this.frameListeners.add(listener);
    return { dispose: () => this.frameListeners.delete(listener) };
  }

  /** A line that was not JSON. Reported rather than thrown: one bad line must not stop the stream. */
  onMalformed(listener: (raw: string, error: unknown) => void): AnalyzerDisposable {
    this.malformedListeners.add(listener);
    return { dispose: () => this.malformedListeners.delete(listener) };
  }

  /**
   * Starts the process if it is not running.
   *
   * Concurrent callers share one attempt; a stop already under way is awaited first, for the same
   * reason from the other direction.
   */
  async ensureStarted(): Promise<void> {
    if (this.disposed) {
      throw new AnalyzerError('UNAVAILABLE', 'The extension is shutting down.');
    }
    if (!this.binaryPath) {
      throw new AnalyzerError('UNAVAILABLE', `The SQL analyzer is unavailable: ${this.unavailableReason ?? 'unknown reason'}.`);
    }
    const stopping = this.stopPromise;
    if (stopping) {
      await stopping;
    }
    if (this.disposed) {
      throw new AnalyzerError('UNAVAILABLE', 'The extension is shutting down.');
    }
    if (this.state === 'ready' && this.child) {
      return;
    }
    this.startPromise ??= this.start().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  /** Writes one protocol line. Throws when there is no process to write to. */
  writeLine(line: string): void {
    const child = this.child;
    if (!child || this.state !== 'ready' || child.exitCode !== null || child.stdin.destroyed) {
      throw new AnalyzerError('UNAVAILABLE', 'The SQL analyzer is not running.');
    }
    child.stdin.write(`${line}\n`);
  }

  /** Stops the process, asking it to shut down first so it can flush. */
  stop(): Promise<void> {
    const current = this.stopPromise;
    if (current) {
      return current;
    }
    const stop = this.performStop();
    this.stopPromise = stop;
    const clear = (): void => {
      if (this.stopPromise === stop) {
        this.stopPromise = undefined;
      }
    };
    stop.then(clear, clear);
    return stop;
  }

  dispose(): void {
    this.disposed = true;
    // Deactivation cannot wait, so the graceful stop runs detached. `deactivate` awaits `stop()`
    // explicitly when it has the opportunity.
    void this.stop();
    this.frameListeners.clear();
    this.malformedListeners.clear();
    this.stateListeners.clear();
  }

  // ------------------------------------------------------------------
  // process management
  // ------------------------------------------------------------------

  private async start(): Promise<void> {
    const binaryPath = this.binaryPath;
    if (!binaryPath) {
      throw new AnalyzerError('UNAVAILABLE', 'The SQL analyzer is unavailable.');
    }
    this.setState('starting');
    this.intentionalStop = false;
    this.stderrBuffer = '';
    this.stderrTail.length = 0;

    const framer = new NdjsonFramer(
      (value, raw) => this.deliverFrame(value, raw),
      (raw, error) => this.deliverMalformed(raw, error),
    );
    this.framer = framer;

    this.logger.debug(`Starting the SQL analyzer: ${binaryPath} ${this.args.join(' ')}`);
    const child = spawn(binaryPath, [...this.args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;

    child.stdout.on('data', (chunk: Buffer) => framer.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => this.onStderr(chunk));
    child.stdin.on('error', (error: Error) => this.onStreamError(child, 'stdin', error));
    child.stdout.on('error', (error: Error) => this.onStreamError(child, 'stdout', error));
    child.stderr.on('error', (error: Error) => this.onStreamError(child, 'stderr', error));
    child.on('exit', (code, signal) => this.onProcessExit(child, code, signal));

    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', () => resolve());
        child.once('error', (error: Error) => {
          reject(new AnalyzerError('UNAVAILABLE', `Could not start the SQL analyzer: ${error.message}`));
        });
      });
    } catch (error) {
      await this.abortStart(child);
      throw error;
    }

    if (this.intentionalStop || this.disposed) {
      // A stop arrived while the process was starting. Announcing 'ready' would fire a state the stop
      // is about to overwrite.
      await this.abortStart(child);
      throw new AnalyzerError('UNAVAILABLE', 'The SQL analyzer is stopping.');
    }

    this.setState('ready');
    this.scheduleStableReset();
  }

  private async abortStart(child: ChildProcessWithoutNullStreams): Promise<void> {
    this.intentionalStop = true;
    if (this.child === child) {
      await this.terminateChild(child);
      this.teardownProcess(child);
    }
    if (!this.disposed) {
      this.setState('stopped');
    }
  }

  private async performStop(): Promise<void> {
    this.intentionalStop = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }

    const starting = this.startPromise;
    if (starting) {
      // A start in flight is aborted rather than waited out: a caller unwinding state should not be
      // held for a process that is about to be torn down anyway.
      this.child?.kill();
      try {
        await starting;
      } catch {
        // Expected: the start was cancelled. Its failure reaches whoever awaited ensureStarted.
      }
    }

    const child = this.child;
    if (!child || child.exitCode !== null) {
      this.teardownProcess();
      this.setState(this.binaryPath ? 'stopped' : 'disabled');
      return;
    }

    this.setState('stopping');
    this.logger.debug('Stopping the SQL analyzer');
    await this.terminateChild(child);
    this.teardownProcess(child);
    this.setState(this.binaryPath ? 'stopped' : 'disabled');
  }

  /**
   * Ends one specific process, gracefully when it still answers.
   *
   * Taking the child as an argument, rather than reading `this.child`, is what stops a stale process
   * from tearing down the current one.
   */
  private async terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    try {
      child.stdin.write(`${JSON.stringify({ id: 'shutdown', method: Methods.shutdown, params: {} })}\n`);
    } catch {
      // The pipe may already be broken; the termination below handles that case.
    }
    if (!(await waitForExit(child, SHUTDOWN_GRACE_MS))) {
      this.logger.debug('The SQL analyzer did not exit in time; terminating it');
      child.kill();
      await waitForExit(child, TERMINATION_TIMEOUT_MS);
    }
  }

  private onStreamError(
    child: ChildProcessWithoutNullStreams,
    stream: 'stdin' | 'stdout' | 'stderr',
    error: Error,
  ): void {
    if (this.child !== child) {
      return;
    }
    this.logger.error(`The SQL analyzer ${stream} stream failed`, error);
    // Fail everything in flight and mark the analyzer unusable now rather than at 'exit': a request
    // queued against a broken pipe would otherwise hang until its timeout.
    this.setState('failed');
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  }

  private onProcessExit(
    child: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.child !== child) {
      // The process this event belongs to has already been replaced; its exit must not touch the
      // current one.
      this.logger.debug('Ignoring the exit of a superseded SQL analyzer process');
      return;
    }

    const wasReady = this.state === 'ready';
    const wasIntentional = this.intentionalStop;

    this.teardownProcess(child);
    if (this.disposed) {
      return;
    }
    if (wasIntentional) {
      this.setState('stopped');
      return;
    }

    this.logger.warn(
      `The SQL analyzer exited unexpectedly (code ${code ?? 'null'}, signal ${signal ?? 'none'}).${this.stderrHint()}`,
    );

    // Only restart a process that had been working: one that dies while starting would otherwise be
    // relaunched in a loop by a bad binary.
    if (wasReady && this.autoRestarts < this.maxRestarts) {
      this.autoRestarts++;
      const delay = this.restartDelayMs * this.autoRestarts;
      // 'failed' now, not when the timer fires: during the back-off a request would otherwise be
      // written into a pipe whose process is gone.
      this.setState('failed');
      this.logger.info(`Restarting the SQL analyzer in ${delay} ms (attempt ${this.autoRestarts} of ${this.maxRestarts})`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        void this.ensureStarted().catch((error: unknown) => {
          this.logger.error('The automatic restart of the SQL analyzer failed', error);
          this.setState('failed');
        });
      }, delay);
      return;
    }

    this.setState('failed');
  }

  /** Drops the process, its framer and its listeners, never touching a process it was not given. */
  private teardownProcess(child?: ChildProcessWithoutNullStreams): void {
    if (child && this.child !== child) {
      return;
    }
    this.framer?.reset();
    this.framer = undefined;

    const current = this.child;
    this.child = undefined;
    this.clearStableTimer();
    if (current) {
      current.removeAllListeners();
      for (const stream of [current.stdin, current.stdout, current.stderr]) {
        // A queued EPIPE would otherwise be emitted into an emitter with no 'error' listener and take
        // the extension host down.
        stream.on('error', () => undefined);
        stream.destroy();
      }
    }
    this.stderrBuffer = '';
  }

  private deliverFrame(frame: unknown, raw: string): void {
    for (const listener of this.frameListeners) {
      try {
        listener(frame, raw);
      } catch (error) {
        this.logger.error('A listener for an SQL analyzer frame threw', error);
      }
    }
  }

  private deliverMalformed(raw: string, error: unknown): void {
    for (const listener of this.malformedListeners) {
      try {
        listener(raw, error);
      } catch (listenerError) {
        this.logger.error('A listener for an unparseable SQL analyzer frame threw', listenerError);
      }
    }
  }

  private onStderr(chunk: Buffer): void {
    this.stderrBuffer += chunk.toString('utf8');
    let newline = this.stderrBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.stderrBuffer.slice(0, newline).replace(/\r$/, '');
      this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
      if (line.trim().length > 0) {
        this.stderrTail.push(line);
        if (this.stderrTail.length > 20) {
          this.stderrTail.shift();
        }
        this.logger.debug(`[analyzer] ${line}`);
      }
      newline = this.stderrBuffer.indexOf('\n');
    }
  }

  private stderrHint(): string {
    if (this.stderrTail.length === 0) {
      return '';
    }
    return `\n  Recent output from the analyzer:\n    ${this.stderrTail.slice(-8).join('\n    ')}`;
  }

  private scheduleStableReset(): void {
    this.clearStableTimer();
    this.stableTimer = setTimeout(() => {
      this.stableTimer = undefined;
      if (this.state === 'ready' && this.autoRestarts !== 0) {
        this.logger.debug('The SQL analyzer is running steadily; the automatic restart budget is reset');
        this.autoRestarts = 0;
      }
    }, STABLE_RUNTIME_MS);
    // A timer does not keep the extension host alive on its own, but an unref'd one is also invisible
    // to a test process that has already stopped the analyzer.
    this.stableTimer.unref?.();
  }

  private clearStableTimer(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = undefined;
    }
  }

  private setState(next: AnalyzerProcessState): void {
    if (this.state === next) {
      return;
    }
    this.state = next;
    this.logger.debug(`SQL analyzer state is now '${next}'`);
    for (const listener of this.stateListeners) {
      try {
        listener(next);
      } catch (error) {
        this.logger.error('A listener for the SQL analyzer state threw', error);
      }
    }
  }
}

/** Resolves true when the process exits within the timeout, false otherwise. */
function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    child.once('exit', onExit);
  });
}
