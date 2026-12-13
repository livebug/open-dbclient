import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as vscode from 'vscode';

import { Config } from '../constants';
import { t } from '../util/i18n';
import { describeError, log } from '../util/logger';
import { locateJava } from './JavaLocator';
import { Events, Methods } from './protocol';
import { BridgeStoppedError, RpcChannel, type RpcEventFrame } from './RpcChannel';

export type BridgeState = 'stopped' | 'starting' | 'ready' | 'stopping' | 'failed';

/**
 * JVM modules opened to driver code.
 *
 * Plenty of JDBC drivers reach into JDK internals by reflection - to read a char array's backing
 * store, to unpick a `ByteBuffer`, to poke at date formatting. Those accesses were legal before
 * Java 9 and are refused by default on Java 17 and later, so drivers that have not been updated
 * fail with `InaccessibleObjectException` at the worst possible moment.
 *
 * Only modules and packages that exist in Java 17 are listed. An `--add-opens` naming something
 * absent is not always harmless: the specification allows a JVM to treat it as fatal, and a bridge
 * that refuses to start is a worse failure than a driver warning. Every entry here was verified to
 * be accepted on a current JDK.
 */
const ADD_OPENS = [
  'java.base/java.lang',
  'java.base/java.lang.reflect',
  'java.base/java.util',
  'java.base/java.text',
  'java.base/java.math',
  'java.base/java.io',
  'java.base/java.net',
  'java.base/java.nio',
  'java.base/sun.nio.ch',
].map((moduleAndPackage) => `--add-opens=${moduleAndPackage}=ALL-UNNAMED`);

/** How long to wait for the bridge to announce itself before giving up. */
const READY_TIMEOUT_MS = 20_000;

/** How long a graceful `system.shutdown` gets before the process is terminated. */
const SHUTDOWN_GRACE_MS = 3_000;

/** How long a terminated process gets to actually disappear. */
const TERMINATION_TIMEOUT_MS = 2_000;

/** Auto-restart attempts allowed after an unexpected exit. */
const MAX_AUTO_RESTARTS = 3;

/** Base delay between automatic restarts; multiplied by the attempt number. */
const AUTO_RESTART_DELAY_MS = 500;

/**
 * How long a restarted bridge must stay up before its crashes stop counting against the restart budget.
 *
 * Resetting on every successful handshake made an out-of-memory loop restart for ever: each new JVM
 * announces itself before it dies doing the work that killed the previous one, so the counter went back
 * to zero every time. Ten seconds is long enough that a crash caused by the first real request cannot
 * pass for stability.
 */
const STABLE_RUNTIME_MS = 10_000;

/** How many stderr lines to retain for failure messages. */
const STDERR_TAIL_LIMIT = 40;

/** A no-op error sink, installed on streams during teardown. */
const ignoreStreamError = (): void => undefined;

/**
 * Owns the bridge child process.
 *
 * The process is started lazily on first use and kept alive for the session, because a JDBC driver
 * costs real time to load and pooled connections only help if the JVM outlives individual requests.
 *
 * Two properties are worth stating because they are what most of this class is about:
 *
 * - **One lifecycle transition at a time.** `stop()` records the promise of the stop it is performing and
 *   `ensureStarted()` waits for it, so a request arriving during a stop cannot spawn a second JVM and then
 *   have the first one's exit tear the new one down. Every process handler is bound to the child it was
 *   registered on and ignores anything that is no longer the current process.
 * - **Failing is a state, not a hang.** A start that cannot spawn Java, a pipe that breaks before the
 *   process exits, and a restart policy that has run out all end in `failed` immediately, so callers get
 *   an error they can show instead of waiting for a timeout.
 */
export class JdbcBridge implements vscode.Disposable {
  private child: ChildProcessWithoutNullStreams | undefined;
  private channel: RpcChannel | undefined;
  private channelSubscription: vscode.Disposable | undefined;
  private state: BridgeState = 'stopped';
  private startPromise: Promise<void> | undefined;
  /** The stop currently in flight, if any. `ensureStarted` waits for it before spawning. */
  private stopPromise: Promise<void> | undefined;
  /** Settles the in-flight handshake when the process is torn down before it can reject on its own. */
  private pendingReady: { readonly reject: (error: Error) => void } | undefined;
  private restartTimer: NodeJS.Timeout | undefined;
  /** Clears the restart budget once the bridge has run long enough to count as healthy. */
  private stableTimer: NodeJS.Timeout | undefined;
  private autoRestarts = 0;
  private intentionalStop = false;
  /** Set while a stop wants the in-flight start to give up instead of completing. */
  private stopRequested = false;
  private disposed = false;
  private stateEmitterDisposed = false;

  private stderrBuffer = '';
  private readonly stderrTail: string[] = [];
  private readonly listeners = new Set<(event: RpcEventFrame) => void>();
  private readonly stateEmitter = new vscode.EventEmitter<BridgeState>();

  /** Fires whenever the process moves between states, so the UI can react. */
  readonly onDidChangeState = this.stateEmitter.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  get currentState(): BridgeState {
    return this.state;
  }

  get isReady(): boolean {
    return this.state === 'ready';
  }

  /** Subscribes to events pushed by the bridge, such as progress and health updates. */
  onEvent(listener: (event: RpcEventFrame) => void): vscode.Disposable {
    this.listeners.add(listener);
    return new vscode.Disposable(() => this.listeners.delete(listener));
  }

  /**
   * Starts the bridge if it is not already running.
   *
   * Concurrent callers share one start attempt; without that, several features activating at once
   * would race to spawn competing processes. A stop that is already under way is awaited first, for the
   * same reason from the other direction.
   */
  async ensureStarted(): Promise<void> {
    const stopping = this.stopPromise;
    if (stopping) {
      log.debug(t('Waiting for the JDBC bridge to stop'));
      await stopping;
    }
    if (this.disposed) {
      throw new BridgeStoppedError(t('The extension is shutting down.'));
    }
    if (this.state === 'ready' && this.child) {
      log.trace('The JDBC bridge is already running');
      return;
    }
    if (this.state === 'stopping') {
      // Defensive: a stop that began after the await above. Spawning here would race the teardown.
      throw new BridgeStoppedError(t('The JDBC bridge is stopping.'));
    }
    if (this.startPromise) {
      // Worth saying out loud: a caller inside this branch pays for the JVM start another caller
      // began, which is the case that makes a first connect look slow for no visible reason.
      log.debug(t('Waiting for the JDBC bridge to finish starting'));
    } else {
      log.debug(t('The JDBC bridge is not running; starting it'));
    }
    this.startPromise ??= this.start().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  /** Sends a request, starting the bridge first if necessary. */
  async request<T>(
    method: string,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    await this.ensureStarted();
    return this.sendWhenReady<T>(method, params, options);
  }

  /**
   * Sends a request only when the bridge is already running.
   *
   * The counterpart of {@link request} for shutdown-shaped calls - unsubscribe, close, stop. Routing those
   * through `ensureStarted` made "stop" able to start the JVM, which is the opposite of what a caller
   * unwinding state wants: after an automatic restart had been abandoned it spawned a fresh process
   * during deactivation, and the process outlived the extension.
   */
  async requestIfReady<T>(
    method: string,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    if (this.disposed) {
      throw new BridgeStoppedError(t('The extension is shutting down.'));
    }
    if (this.stopPromise || this.state === 'stopping') {
      throw new BridgeStoppedError(t('The JDBC bridge is stopping.'));
    }
    return this.sendWhenReady<T>(method, params, options);
  }

  /** Stops and starts the bridge, which also drops every open connection. */
  async restart(): Promise<void> {
    await this.stop();
    this.disposed = false;
    this.intentionalStop = false;
    this.autoRestarts = 0;
    await this.ensureStarted();
  }

  /**
   * Stops the bridge, asking it to shut down gracefully first.
   *
   * A graceful stop matters: the bridge closes pooled connections on the way out, and a database
   * that sees connections vanish instead may take a while to notice, holding server-side resources
   * in the meantime.
   *
   * The returned promise is recorded so that a concurrent {@link ensureStarted} waits for the stop to
   * finish rather than spawning a process the stop is about to tear down.
   */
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
    // Both outcomes clear the recorded promise; the rejection (should there ever be one) still reaches
    // the caller through the returned promise.
    stop.then(clear, clear);
    return stop;
  }

  dispose(): void {
    this.disposed = true;
    // Deactivation cannot wait, so the graceful stop runs detached. `deactivate` awaits `stop()`
    // explicitly when it has the opportunity.
    void this.stop();
    this.listeners.clear();
    this.stateEmitterDisposed = true;
    this.stateEmitter.dispose();
  }

  // ------------------------------------------------------------------
  // process management
  // ------------------------------------------------------------------

  private async start(): Promise<void> {
    const startedAt = Date.now();
    this.setState('starting');
    this.intentionalStop = false;
    this.stopRequested = false;

    let child: ChildProcessWithoutNullStreams | undefined;
    try {
      const jarPath = this.resolveBridgeJar();
      // Timed on its own: probing for Java spawns `java -version` for each candidate, so on a machine
      // where the configured JDK is stale this is not the instantaneous step it looks like.
      const javaLookupStartedAt = Date.now();
      const java = await locateJava();
      if (this.stopRequested || this.disposed) {
        throw new BridgeStoppedError(t('The JDBC bridge is stopping.'));
      }
      const args = this.buildArgs(jarPath);

      log.info(t('Starting the JDBC bridge with {0}', java.executable));
      log.debug(t('Java lookup took {0} ms', Date.now() - javaLookupStartedAt));
      log.debug(`Bridge arguments: ${args.join(' ')}`);

      const spawned = this.spawnBridge(java.executable, args);
      child = spawned;
      const spawnedAt = Date.now();

      this.child = spawned;
      this.stderrBuffer = '';
      this.stderrTail.length = 0;

      const channel = new RpcChannel((line) => this.writeLine(line));
      this.channel = channel;
      // Kept as a field rather than pushed onto a list nobody empties: every start used to add one more
      // subscription that was only dropped when the extension deactivated, so a session that restarted the
      // bridge leaked a listener per restart.
      this.channelSubscription = channel.onEvent((event) => {
        // Mirror bridge stderr into the log so a user sees driver chatter in context, not only
        // when a request happens to fail.
        if (event.method === Events.log) {
          log.debug(`[bridge] ${JSON.stringify(event.params ?? {})}`);
        }
        for (const listener of this.listeners) {
          try {
            listener(event);
          } catch (error) {
            log.error(error, `A listener for bridge event '${event.method}' threw`);
          }
        }
      });

      spawned.stdout.on('data', (chunk: Buffer) => channel.accept(chunk));
      spawned.stderr.on('data', (chunk: Buffer) => this.onStderr(chunk));
      // The streams fail independently of the process: when the JVM is killed or runs out of memory, the
      // next write to the pipe reports EPIPE asynchronously, and Node raises it as an 'error' event on the
      // stream. An 'error' event with no listener is rethrown by the emitter, so without these the
      // extension host dies in the window between the pipe breaking and the process's 'exit' arriving.
      spawned.stdin.on('error', (error: Error) => this.onStreamError(spawned, 'stdin', error));
      spawned.stdout.on('error', (error: Error) => this.onStreamError(spawned, 'stdout', error));
      spawned.stderr.on('error', (error: Error) => this.onStreamError(spawned, 'stderr', error));
      spawned.on('error', (error) => this.onProcessError(spawned, error));
      spawned.on('exit', (code, signal) => this.onProcessExit(spawned, code, signal));

      await this.waitForReady(spawned, channel, java.executable);

      if (this.stopRequested || this.disposed) {
        // A stop arrived while the handshake completed. Announcing 'ready' here would fire a state the
        // stop is about to overwrite, and callers would queue work against a process being torn down.
        throw new BridgeStoppedError(t('The JDBC bridge is stopping.'));
      }
      log.debug(
        t('The bridge announced itself {0} ms after the process was spawned', Date.now() - spawnedAt),
      );

      this.setState('ready');
      this.scheduleStableReset();
      // The figure a first connect needs in order to be read correctly: this whole step happens before
      // the bridge sees the request, so none of it can appear in the bridge's own connect time.
      log.info(
        t(
          'The JDBC bridge started in {0} ms (Java lookup + process start + handshake)',
          Date.now() - startedAt,
        ),
      );
    } catch (error) {
      await this.abortStart(child);
      if (!this.stopRequested && !this.disposed) {
        this.setState('failed');
      }
      throw error;
    }
  }

  private spawnBridge(executable: string, args: readonly string[]): ChildProcessWithoutNullStreams {
    try {
      return spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      // The synchronous failure mode (malformed arguments, invalid stdio). ENOENT and EACCES arrive
      // asynchronously instead, through the child's 'error' event.
      throw new Error(t("Could not start Java at '{0}': {1}", executable, describeError(error)));
    }
  }

  private waitForReady(
    child: ChildProcessWithoutNullStreams,
    channel: RpcChannel,
    executable: string,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let subscription: vscode.Disposable | undefined;

      const finish = (error?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.pendingReady = undefined;
        if (timer) {
          clearTimeout(timer);
        }
        subscription?.dispose();
        child.off('exit', onExit);
        child.off('error', onError);
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };

      const onExit = (code: number | null): void => {
        finish(
          new Error(
            t(
              'The JDBC bridge exited with code {0} before it was ready.{1}',
              code ?? 'null',
              this.stderrHint(),
            ),
          ),
        );
      };

      // A spawn that cannot start Java reports through 'error' and may never emit 'exit', so waiting for
      // the handshake timeout would delay the real message by twenty seconds. Rejecting immediately also
      // stops the start from being treated as a slow start rather than a failure.
      const onError = (error: Error): void => {
        finish(
          new Error(t("Could not start Java at '{0}': {1}", executable, describeError(error))),
        );
      };

      timer = setTimeout(() => {
        finish(
          new Error(
            t(
              'The JDBC bridge did not become ready within {0} ms.{1}',
              READY_TIMEOUT_MS,
              this.stderrHint(),
            ),
          ),
        );
      }, READY_TIMEOUT_MS);

      subscription = channel.onEvent((event) => {
        if (event.method === Events.ready) {
          log.debug(`Bridge announced itself: ${JSON.stringify(event.params ?? {})}`);
          finish();
        }
      });

      child.once('exit', onExit);
      child.once('error', onError);
      // The process handlers are registered before this promise, so an exit is delivered to them first -
      // and they tear the process down, which removes the listeners this promise relies on. Recording a
      // reject hook lets the teardown settle the wait instead of leaving it to the twenty-second timeout.
      this.pendingReady = { reject: (error: Error) => finish(error) };
    });
  }

  /**
   * Tears down a start that did not reach 'ready'.
   *
   * Deliberately not `stop()`: a stop called here would wait for the very start promise this code runs
   * inside, and the two would wait for each other. The external stop, if there is one, is already waiting
   * for the start to settle and will finish the state transition afterwards.
   */
  private async abortStart(child: ChildProcessWithoutNullStreams | undefined): Promise<void> {
    this.intentionalStop = true;
    if (child) {
      if (this.child === child) {
        await this.terminateChild(child);
        this.teardownProcess(child);
      }
      // Otherwise the process is already gone - torn down by its own exit handler - and the fields must be
      // left as they are rather than cleaned a second time.
      return;
    }
    this.teardownProcess();
  }

  private async performStop(): Promise<void> {
    const startedAt = Date.now();
    this.intentionalStop = true;
    this.stopRequested = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }

    // A start in flight is aborted rather than waited out: the handshake alone can take twenty seconds, and
    // a caller unwinding state should not be held for a process that is about to be torn down anyway.
    // Killing the child makes waitForReady fail at once; the start path cleans up after itself and rejects.
    const starting = this.startPromise;
    if (starting) {
      log.debug(t('Stopping the JDBC bridge while it is starting'));
      this.child?.kill();
      try {
        await starting;
      } catch {
        // Expected: the start was cancelled. Its failure is reported to whoever awaits ensureStarted.
      }
    }
    this.stopRequested = false;

    const child = this.child;
    if (!child || child.exitCode !== null) {
      this.teardownProcess();
      this.setState('stopped');
      return;
    }

    this.setState('stopping');
    log.info(t('Stopping the JDBC bridge'));

    await this.terminateChild(child);
    this.teardownProcess(child);
    this.setState('stopped');
    log.debug(t('The JDBC bridge stopped in {0} ms', Date.now() - startedAt));
  }

  /**
   * Ends one specific process, gracefully when it still answers.
   *
   * Taking the child as an argument rather than reading `this.child` is what keeps a stale process from
   * being able to tear down the current one: the call only ever touches the process it was given.
   */
  private async terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (child.pid === undefined) {
      // Spawn failed before a process existed (ENOENT, EACCES); there is nothing to wait for and no
      // 'exit' may ever arrive.
      return;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    try {
      child.stdin.write(`${JSON.stringify({ id: 'shutdown', method: Methods.shutdown, params: {} })}\n`);
    } catch {
      // The pipe may already be broken; the termination below handles that case.
    }

    if (!(await waitForExit(child, SHUTDOWN_GRACE_MS))) {
      log.debug(t('The JDBC bridge did not exit in time; terminating it'));
      child.kill();
      await waitForExit(child, TERMINATION_TIMEOUT_MS);
    }
  }

  private onProcessError(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (this.child !== child) {
      return;
    }
    log.error(error, t('The JDBC bridge process reported an error'));
    // Before readiness this is the spawn failing (ENOENT, EACCES) and the message that waitForReady is
    // about to reject with; moving the state now means no caller observes 'starting' after the failure.
    if (this.state === 'starting') {
      this.setState('failed');
    }
  }

  /**
   * Handles a broken pipe on one of the child's streams.
   *
   * This is the crash window the old code missed: after the JVM is killed or exhausts its heap, the next
   * write reports EPIPE asynchronously - before the process's 'exit' is delivered. With no 'error'
   * listener, Node rethrows that as an uncaught exception and takes the extension host with it.
   */
  private onStreamError(
    child: ChildProcessWithoutNullStreams,
    stream: 'stdin' | 'stdout' | 'stderr',
    error: Error,
  ): void {
    if (this.child !== child) {
      // An older process whose pipes no longer matter; the current one is untouched.
      return;
    }
    log.error(error, t('The JDBC bridge {0} stream failed: {1}', stream, describeError(error)));
    // Fail everything in flight and mark the bridge unusable now rather than at 'exit': a request queued
    // against a broken pipe would hang until its timeout, and the state is what callers branch on.
    this.channel?.dispose(new BridgeStoppedError(t('The JDBC bridge stopped.')));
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
      // The process this event belongs to has already been replaced. Its exit must not touch the current
      // one - a delayed exit tearing down the process that had just started was the failure this guard
      // exists for.
      log.debug(t('Ignoring the exit of a superseded JDBC bridge process'));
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

    const summary = `code ${code ?? 'null'}, signal ${signal ?? 'none'}`;
    log.warn(t('The JDBC bridge exited unexpectedly ({0}).{1}', summary, this.stderrHint()));

    // Only restart a process that had been working. A bridge that dies during startup - a bad jar,
    // an incompatible driver - would otherwise be relaunched in a loop.
    if (wasReady && this.autoRestarts < MAX_AUTO_RESTARTS) {
      this.autoRestarts++;
      const delay = AUTO_RESTART_DELAY_MS * this.autoRestarts;
      // 'failed' now, not when the timer fires: during the back-off `isReady` would otherwise still be
      // true, so a request arriving in that window is written into a pipe whose process is gone.
      this.setState('failed');
      log.info(
        t(
          'Restarting the JDBC bridge in {0} ms (attempt {1} of {2}).',
          delay,
          this.autoRestarts,
          MAX_AUTO_RESTARTS,
        ),
      );
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        void this.ensureStarted().catch((error: unknown) => {
          log.error(error, t('The automatic restart of the JDBC bridge failed'));
          this.setState('failed');
        });
      }, delay);
      return;
    }

    this.setState('failed');
  }

  /**
   * Drops the process, its channel and its listeners.
   *
   * The child is passed in - or absent when there is nothing to drop - so this can never tear down a
   * process it was not told about. Late pipe errors are given a no-op sink before the streams are
   * destroyed: once our real handlers are removed, a queued EPIPE would otherwise be emitted into an
   * emitter with no 'error' listener and become an uncaught exception.
   */
  private teardownProcess(child?: ChildProcessWithoutNullStreams): void {
    if (child && this.child !== child) {
      return;
    }
    // Fail any handshake still waiting: the listeners it would have settled on are removed below, so
    // without this a process that died during startup would look like a slow start for twenty seconds.
    const pendingReady = this.pendingReady;
    this.pendingReady = undefined;
    pendingReady?.reject(new Error(t('The JDBC bridge process ended before it became ready.')));

    this.channel?.dispose(new BridgeStoppedError(t('The JDBC bridge stopped.')));
    this.channel = undefined;
    this.channelSubscription?.dispose();
    this.channelSubscription = undefined;

    const current = this.child;
    this.child = undefined;
    this.clearStableTimer();
    if (current) {
      current.removeAllListeners();
      for (const stream of [current.stdin, current.stdout, current.stderr]) {
        stream.on('error', ignoreStreamError);
        stream.destroy();
      }
    }
    this.stderrBuffer = '';
  }

  private scheduleStableReset(): void {
    this.clearStableTimer();
    this.stableTimer = setTimeout(() => {
      this.stableTimer = undefined;
      if (this.state === 'ready' && this.autoRestarts !== 0) {
        log.debug(t('The JDBC bridge is running steadily; the automatic restart budget is reset'));
        this.autoRestarts = 0;
      }
    }, STABLE_RUNTIME_MS);
  }

  private clearStableTimer(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = undefined;
    }
  }

  private sendWhenReady<T>(
    method: string,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<T> {
    const channel = this.channel;
    if (!channel || this.state !== 'ready') {
      throw new BridgeStoppedError();
    }
    return channel.request<T>(method, params, options);
  }

  private writeLine(line: string): void {
    const child = this.child;
    if (!child || child.exitCode !== null || child.stdin.destroyed) {
      throw new BridgeStoppedError();
    }
    child.stdin.write(`${line}\n`);
  }

  private onStderr(chunk: Buffer): void {
    this.stderrBuffer += chunk.toString('utf8');
    let newline = this.stderrBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.stderrBuffer.slice(0, newline).replace(/\r$/, '');
      this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
      this.recordStderrLine(line);
      newline = this.stderrBuffer.indexOf('\n');
    }
  }

  /**
   * Routes a bridge stderr line to the matching log level.
   *
   * The bridge prefixes each line with `HH:mm:ss.SSS LEVEL `, so its own diagnostics arrive with the
   * right severity. Anything without that shape is raw driver output, which is kept at debug level
   * and retained in the tail for failure messages.
   */
  private recordStderrLine(line: string): void {
    if (!line.trim()) {
      return;
    }
    this.stderrTail.push(line);
    if (this.stderrTail.length > STDERR_TAIL_LIMIT) {
      this.stderrTail.shift();
    }

    const match = /^\d{2}:\d{2}:\d{2}\.\d{3}\s+([A-Z]+)\s+([\s\S]*)$/.exec(line);
    if (!match) {
      log.debug(`[stderr] ${line}`);
      return;
    }

    const [, level, message] = match;
    switch (level) {
      case 'ERROR':
        log.error(`[bridge] ${message}`);
        break;
      case 'WARN':
        log.warn(`[bridge] ${message}`);
        break;
      case 'DEBUG':
        log.debug(`[bridge] ${message}`);
        break;
      case 'TRACE':
        log.trace(`[bridge] ${message}`);
        break;
      default:
        log.info(`[bridge] ${message}`);
        break;
    }
  }

  private stderrHint(): string {
    if (this.stderrTail.length === 0) {
      return '';
    }
    const tail = this.stderrTail.slice(-8).join('\n    ');
    return `\n  ${t('Recent output from the bridge:')}\n    ${tail}`;
  }

  private setState(next: BridgeState): void {
    if (this.state === next) {
      return;
    }
    this.state = next;
    log.debug(`Bridge state is now '${next}'`);
    if (!this.stateEmitterDisposed) {
      this.stateEmitter.fire(next);
    }
  }

  private resolveBridgeJar(): string {
    const jarPath = vscode.Uri.joinPath(this.context.extensionUri, 'resources', 'bridge.jar').fsPath;
    if (!existsSync(jarPath)) {
      throw new Error(
        t(
          'The JDBC bridge is missing from this installation (expected at {0}). Reinstall the extension, or run "npm run bridge:compile" in a development checkout.',
          jarPath,
        ),
      );
    }
    return jarPath;
  }

  private buildArgs(jarPath: string): string[] {
    const configuration = vscode.workspace.getConfiguration();
    const heap = configuration.get<string>(Config.jvmMaxHeap, '1g').trim() || '1g';
    const extraArgs = configuration.get<string[]>(Config.javaArgs, []).filter((arg) => arg.trim().length > 0);
    const logLevel = configuration.get<string>(Config.logLevel, 'info');

    return [
      `-Xmx${heap}`,

      // A heap that has been exhausted cannot be repaired from inside the process: every further
      // allocation fails, including the ones a recovery message needs. Exiting on the first OOM lets
      // the supervised restart do its job with a fresh JVM - and a fresh JVM is also why the driver
      // classpath is reloaded on the way back up.
      '-XX:+ExitOnOutOfMemoryError',

      // Force UTF-8 on every stream. On Java 17 the platform default encoding is still derived from
      // the host locale, so on a Windows machine set to a legacy codepage every non-ASCII table name
      // or value would be mangled on its way through the protocol.
      '-Dfile.encoding=UTF-8',
      '-Dsun.jnu.encoding=UTF-8',
      '-Dsun.stdout.encoding=UTF-8',
      '-Dsun.stderr.encoding=UTF-8',

      // Some drivers (Oracle's in particular) probe for a display and log loudly when they find none.
      '-Djava.awt.headless=true',

      `-Dopendbclient.logLevel=${logLevel}`,

      ...ADD_OPENS,
      ...extraArgs,

      '-jar',
      jarPath,
    ];
  }
}

/** Resolves true when the process exits within the timeout, false otherwise. */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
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
    child.once('exit', onExit);
  });
}
