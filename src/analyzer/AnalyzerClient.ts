import {
  ErrorCodes,
  Methods,
  PROTOCOL_VERSION,
  type AnalyzeResult,
  type AnalyzerEventFrame,
  type AnalyzerInfo,
  type CatalogTable,
  type InitializeResult,
  type Lineage,
  type PongResult,
  type RepoQueryResult,
  type RepoScanResult,
  type SplitStatement,
  type ValidateResult,
} from './protocol.ts';
import {
  AnalyzerError,
  type AnalyzerDisposable,
  type AnalyzerLogger,
  type AnalyzerProcess,
  type AnalyzerProcessState,
  silentAnalyzerLogger,
} from './AnalyzerProcess.ts';

/** Applied when a request does not bring its own deadline. */
const DEFAULT_TIMEOUT_MS = 10_000;

/** Handshake and teardown-shaped calls get a shorter one: nothing useful happens after a stall. */
const HANDSHAKE_TIMEOUT_MS = 5_000;

/**
 * Code used for a request the caller withdrew.
 *
 * Local only: the protocol has no cancel method, so the server keeps working on it and its response is
 * discarded by id. Named like the protocol's own codes so callers can branch on one vocabulary.
 */
export const CANCELLED_CODE = 'CANCELLED';

export interface AnalyzerRequestOptions {
  /** Milliseconds before the request is rejected with `TIMEOUT`. Zero disables the deadline. */
  readonly timeoutMs?: number;
  /** Withdraws the request. The response, if it still arrives, is ignored. */
  readonly signal?: AbortSignal;
}

export interface AnalyzerClientOptions {
  readonly process: AnalyzerProcess;
  readonly logger?: AnalyzerLogger;
  /** Protocol version offered to the server. Defaults to {@link PROTOCOL_VERSION}. */
  readonly protocolVersion?: number;
}

interface PendingRequest {
  readonly method: string;
  readonly startedAt: number;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  subscription?: AnalyzerDisposable;
}

/**
 * The request side of the analyzer protocol.
 *
 * Correlation, deadlines and cancellation live here; spawning and restarting live in
 * {@link AnalyzerProcess}. That split is what lets the process be replaced underneath without the
 * caller noticing more than a rejected promise, and it keeps the protocol logic importable by tests
 * that never spawn anything.
 *
 * The client accepts either response spelling - `{id, ok: true, result}` as the task book specifies,
 * and `{id, result}` as the older design note draws it - because the two documents disagreed and a
 * client that insists on one turns that disagreement into a mysterious timeout.
 */
export class AnalyzerClient implements AnalyzerDisposable {
  private readonly analyzer: AnalyzerProcess;
  private readonly logger: AnalyzerLogger;
  private readonly protocolVersion: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly eventListeners = new Set<(event: AnalyzerEventFrame) => void>();
  private readonly subscriptions: AnalyzerDisposable[] = [];
  private counter = 0;
  private malformed = 0;
  private disposed = false;
  private initialized = false;

  constructor(options: AnalyzerClientOptions) {
    this.analyzer = options.process;
    this.logger = options.logger ?? silentAnalyzerLogger;
    this.protocolVersion = options.protocolVersion ?? PROTOCOL_VERSION;

    this.subscriptions.push(
      this.analyzer.onFrame((frame) => this.handleFrame(frame)),
      this.analyzer.onMalformed((raw, error) => {
        // A stray line is reported and skipped: the analyzer writes log lines to stderr, but a
        // half-written frame on stdout is still not a reason to abandon every request in flight.
        this.malformed++;
        this.logger.warn(`Ignoring an unparseable frame from the SQL analyzer: ${describe(error)} (${truncate(raw)})`);
      }),
      this.analyzer.onDidChangeState((state) => this.onStateChanged(state)),
    );
  }

  /** False when no binary was found; callers use this to keep diagnostics off. */
  get isAvailable(): boolean {
    return this.analyzer.isAvailable;
  }

  get isReady(): boolean {
    return this.analyzer.isReady;
  }

  get state(): AnalyzerProcessState {
    return this.analyzer.currentState;
  }

  /** True once `analyzer.initialize` has been answered. Diagnostics wait for it. */
  get isInitialized(): boolean {
    return this.initialized;
  }

  /** Frames that were not JSON. A number rather than a log line only, so a test can assert on it. */
  get malformedFrames(): number {
    return this.malformed;
  }

  /** Requests awaiting a response. */
  get inFlight(): number {
    return this.pending.size;
  }

  /** Subscribes to `ready`, `log`, `progress` and any future push. */
  onEvent(listener: (event: AnalyzerEventFrame) => void): AnalyzerDisposable {
    this.eventListeners.add(listener);
    return { dispose: () => this.eventListeners.delete(listener) };
  }

  /** Starts the process if needed, then performs the protocol handshake. */
  async initialize(workspaceRoot: string): Promise<InitializeResult> {
    const result = await this.request<InitializeResult>(
      Methods.initialize,
      { protocolVersion: this.protocolVersion, workspaceRoot },
      { timeoutMs: HANDSHAKE_TIMEOUT_MS },
    );
    if (typeof result.protocolVersion === 'number' && result.protocolVersion !== this.protocolVersion) {
      throw new AnalyzerError(
        ErrorCodes.protocolMismatch,
        `The SQL analyzer speaks protocol ${result.protocolVersion}; this extension speaks ${this.protocolVersion}.`,
      );
    }
    this.initialized = true;
    this.logger.info(`The SQL analyzer is ready (version ${result.version}, dialects: ${result.dialects.join(', ')})`);
    return result;
  }

  /** Liveness check; the server answers `pong`. */
  async ping(options?: AnalyzerRequestOptions): Promise<PongResult> {
    return this.request<PongResult>(Methods.ping, {}, { timeoutMs: HANDSHAKE_TIMEOUT_MS, ...options });
  }

  /** Version, protocol version and the dialects the binary was built with. */
  async info(options?: AnalyzerRequestOptions): Promise<AnalyzerInfo> {
    return this.request<AnalyzerInfo>(Methods.info, {}, { timeoutMs: HANDSHAKE_TIMEOUT_MS, ...options });
  }

  /** Diagnostics, scopes, the physical tables the script needs, and lineage. */
  async analyze(
    text: string,
    dialect: string,
    options?: AnalyzerRequestOptions & { readonly connectionId?: string; readonly textHash?: string },
  ): Promise<AnalyzeResult> {
    return this.request<AnalyzeResult>(
      Methods.analyze,
      {
        text,
        dialect,
        connectionId: options?.connectionId ?? '',
        textHash: options?.textHash ?? '',
      },
      { timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: options?.signal },
    );
  }

  /**
   * Syntax and dialect check for a statement the extension is about to hand to the user.
   *
   * The shorter default deadline is deliberate: this runs on the copy path, where waiting seconds for
   * a second opinion is worse than not having one.
   */
  async validate(text: string, dialect: string, options?: AnalyzerRequestOptions): Promise<ValidateResult> {
    return this.request<ValidateResult>(
      Methods.validate,
      { text, dialect },
      { timeoutMs: options?.timeoutMs ?? 2_000, signal: options?.signal },
    );
  }

  /** Table and column lineage for one script, using the catalog already pushed for the connection. */
  async lineage(
    text: string,
    dialect: string,
    options?: AnalyzerRequestOptions & { readonly connectionId?: string; readonly scriptName?: string },
  ): Promise<Lineage> {
    return this.request<Lineage>(
      Methods.lineage,
      {
        text,
        dialect,
        connectionId: options?.connectionId ?? '',
        ...(options?.scriptName ? { scriptName: options.scriptName } : {}),
      },
      { timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: options?.signal },
    );
  }

  /** Scans a directory of SQL files and builds the repository lineage index in the analyzer. */
  async repoScan(root: string, dialect: string, options?: AnalyzerRequestOptions): Promise<RepoScanResult> {
    return this.request<RepoScanResult>(
      Methods.repoScan,
      { root, dialect },
      { timeoutMs: options?.timeoutMs ?? 5 * DEFAULT_TIMEOUT_MS, signal: options?.signal },
    );
  }

  /** Queries the index built by the last {@link repoScan}. */
  async queryLineage(
    kind: string,
    target: string,
    options?: AnalyzerRequestOptions & { readonly depth?: number },
  ): Promise<RepoQueryResult> {
    return this.request<RepoQueryResult>(
      Methods.query,
      {
        kind,
        target,
        ...(options?.depth !== undefined ? { depth: options.depth } : {}),
      },
      { timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: options?.signal },
    );
  }

  /** Statement boundaries with ranges, for the shadow comparison against the TypeScript scanner. */
  async split(text: string, dialect: string, options?: AnalyzerRequestOptions): Promise<readonly SplitStatement[]> {
    const result = await this.request<{ statements?: readonly SplitStatement[] }>(
      Methods.split,
      { text, dialect },
      { timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: options?.signal },
    );
    return result.statements ?? [];
  }

  /** Pushes column metadata for tables the script needs, so the analyzer can resolve them. */
  async upsertCatalog(
    connectionId: string,
    tables: readonly CatalogTable[],
    options?: AnalyzerRequestOptions,
  ): Promise<void> {
    await this.request(
      Methods.catalogUpsert,
      { connectionId, tables },
      { timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: options?.signal },
    );
  }

  /** Drops the catalog one connection pushed, so a reconnect cannot analyse against stale columns. */
  async clearCatalog(connectionId: string, options?: AnalyzerRequestOptions): Promise<void> {
    await this.request(Methods.catalogClear, { connectionId }, { timeoutMs: HANDSHAKE_TIMEOUT_MS, ...options });
  }

  /**
   * Formats a script and returns the rendered text.
   *
   * The renderer lives on the Go side because keyword casing and indentation are dialect knowledge; the
   * caller is responsible for replacing the document, and for the undo entry that implies.
   */
  async format(
    text: string,
    dialect: string,
    indent?: string,
    options?: AnalyzerRequestOptions,
  ): Promise<string> {
    const result = await this.request<{ text?: string }>(
      Methods.format,
      { text, dialect, indent: indent ?? '    ' },
      { timeoutMs: options?.timeoutMs ?? 5_000, signal: options?.signal },
    );
    return result.text ?? text;
  }

  /**
   * Sends a request and resolves with its result.
   *
   * Starts the process if it is not running, so a caller does not have to sequence "start, handshake,
   * request" by hand. A request made while the analyzer is unavailable rejects immediately with
   * `UNAVAILABLE` rather than waiting for a process that will never exist.
   */
  async request<T>(
    method: string,
    params?: Record<string, unknown>,
    options?: AnalyzerRequestOptions,
  ): Promise<T> {
    if (this.disposed) {
      throw new AnalyzerError('UNAVAILABLE', 'The SQL analyzer client has been disposed.');
    }
    if (!this.analyzer.isAvailable) {
      throw new AnalyzerError('UNAVAILABLE', `The SQL analyzer is unavailable: ${this.analyzer.reason ?? 'unknown reason'}.`);
    }
    await this.analyzer.ensureStarted();
    return this.send<T>(method, params, options);
  }

  /**
   * Sends a request only when the process is already running.
   *
   * The counterpart of {@link request} for shutdown-shaped calls: routing "clean up" through a
   * start would spawn a process during deactivation.
   */
  async requestIfReady<T>(
    method: string,
    params?: Record<string, unknown>,
    options?: AnalyzerRequestOptions,
  ): Promise<T> {
    if (this.disposed || !this.analyzer.isReady) {
      throw new AnalyzerError('UNAVAILABLE', 'The SQL analyzer is not running.');
    }
    return this.send<T>(method, params, options);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.failPending(new AnalyzerError('UNAVAILABLE', 'The SQL analyzer client has been disposed.'));
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.subscriptions.length = 0;
    this.eventListeners.clear();
  }

  // ------------------------------------------------------------------
  // internals
  // ------------------------------------------------------------------

  private send<T>(
    method: string,
    params: Record<string, unknown> | undefined,
    options: AnalyzerRequestOptions | undefined,
  ): Promise<T> {
    const id = String(++this.counter);
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const signal = options?.signal;

    if (signal?.aborted) {
      return Promise.reject(new AnalyzerError(CANCELLED_CODE, `Request '${method}' was cancelled.`));
    }

    return new Promise<T>((resolve, reject) => {
      const pending: PendingRequest = {
        method,
        startedAt: Date.now(),
        resolve: resolve as (value: unknown) => void,
        reject,
      };

      const settle = (): void => {
        if (pending.timer) {
          clearTimeout(pending.timer);
        }
        pending.subscription?.dispose();
        this.pending.delete(id);
      };

      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          settle();
          // The request is still running on the server; the caller gets a failure and the response,
          // should it arrive, is dropped as an unknown id.
          this.logger.warn(`Analyzer request '${method}' timed out after ${timeoutMs} ms`);
          reject(
            new AnalyzerError(
              ErrorCodes.timeout,
              `Timed out after ${timeoutMs} ms waiting for '${method}'. The request may still be running.`,
            ),
          );
        }, timeoutMs);
        pending.timer.unref?.();
      }

      if (signal) {
        const onAbort = (): void => {
          settle();
          reject(new AnalyzerError(CANCELLED_CODE, `Request '${method}' was cancelled.`));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        pending.subscription = { dispose: () => signal.removeEventListener('abort', onAbort) };
      }

      this.pending.set(id, pending);
      try {
        this.analyzer.writeLine(JSON.stringify({ id, method, params: params ?? {} }));
        this.logger.debug(`Analyzer request '${method}' sent as #${id}`);
      } catch (error) {
        settle();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private onStateChanged(state: AnalyzerProcessState): void {
    if (state === 'failed' || state === 'stopped' || state === 'stopping') {
      this.initialized = false;
      this.failPending(new AnalyzerError('UNAVAILABLE', 'The SQL analyzer stopped.'));
    }
  }

  /** Fails every outstanding request: a hang is far harder to diagnose than an explicit failure. */
  private failPending(reason: Error): void {
    if (this.pending.size === 0) {
      return;
    }
    const outstanding = [...this.pending.values()];
    this.pending.clear();
    for (const pending of outstanding) {
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      pending.subscription?.dispose();
      pending.reject(reason);
    }
  }

  private handleFrame(value: unknown): void {
    if (!isRecord(value)) {
      this.malformed++;
      this.logger.warn('Ignoring a frame from the SQL analyzer that is not a JSON object');
      return;
    }

    if (value.type === 'event') {
      const name = typeof value.event === 'string' ? value.event : typeof value.method === 'string' ? value.method : '';
      if (!name) {
        this.malformed++;
        this.logger.warn('Ignoring an event frame with no name');
        return;
      }
      const event: AnalyzerEventFrame = {
        type: 'event',
        event: name,
        params: isRecord(value.params) ? value.params : undefined,
      };
      for (const listener of this.eventListeners) {
        try {
          listener(event);
        } catch (error) {
          this.logger.error(`A handler for SQL analyzer event '${name}' threw`, error);
        }
      }
      return;
    }

    const id = value.id;
    if (typeof id !== 'string') {
      this.malformed++;
      this.logger.warn('Ignoring a response frame with no request id');
      return;
    }

    const pending = this.pending.get(id);
    if (!pending) {
      // Expected for a request abandoned by a timeout or a cancellation.
      this.logger.debug(`Received a response for unknown analyzer request id '${id}'`);
      return;
    }

    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    pending.subscription?.dispose();
    this.pending.delete(id);
    const elapsedMillis = Date.now() - pending.startedAt;

    if (value.ok === false) {
      const failure = toAnalyzerError(value.error, pending.method);
      this.logger.debug(`Analyzer request '${pending.method}' failed after ${elapsedMillis} ms: [${failure.code}] ${failure.message}`);
      pending.reject(failure);
      return;
    }
    if (value.ok === true || 'result' in value) {
      // `ok` is absent on the spelling the design note draws (`{id, result}`); treat a bare result as
      // success rather than as a malformed frame, since that is a document disagreement, not a bug in
      // the server the user could do anything about.
      this.logger.debug(`Analyzer request '${pending.method}' completed in ${elapsedMillis} ms`);
      pending.resolve(value.result);
      return;
    }

    pending.reject(new AnalyzerError('MALFORMED', `The SQL analyzer answered '${pending.method}' with no ok field or result.`));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toAnalyzerError(payload: unknown, method: string): AnalyzerError {
  if (!isRecord(payload)) {
    return new AnalyzerError('MALFORMED', `The SQL analyzer failed '${method}' without any detail.`);
  }
  const code = typeof payload.code === 'string' ? payload.code : 'UNKNOWN';
  const message = typeof payload.message === 'string' ? payload.message : `The SQL analyzer failed '${method}'.`;
  return new AnalyzerError(code, message);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(text: string, limit = 200): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}...`;
}
