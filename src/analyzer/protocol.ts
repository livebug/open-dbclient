/**
 * The analyzer wire protocol, mirrored from `contracts/analyzer.json`.
 *
 * The contract file is the single source of truth for *which* methods, events and error codes exist;
 * this module is the only place they are spelled out in TypeScript, and `scripts/check-contracts.mjs`
 * compares the two sets on every `npm test`. The payload shapes below are not restated in the contract
 * - like the bridge, field-level types live here - except for the `params` / `result` field lists the
 * contract already pins.
 *
 * Kept free of `vscode` and of any other runtime import so unit tests can import it directly:
 * `node --test` runs these files through Node's type stripping, where a `vscode` import would fail.
 */

/** Protocol version this client speaks. Sent with `analyzer.initialize` and compared on the reply. */
export const PROTOCOL_VERSION = 1;

/** Methods the extension can invoke. Values mirror `contracts/analyzer.json`. */
export const Methods = {
  // lifecycle
  ping: 'system.ping',
  info: 'system.info',
  shutdown: 'system.shutdown',
  initialize: 'analyzer.initialize',

  // catalog, pushed per connection
  catalogUpsert: 'catalog.upsert',
  catalogClear: 'catalog.clear',

  // analysis
  analyze: 'analyzer.analyze',
  validate: 'analyzer.validate',
  split: 'analyzer.split',
  lineage: 'analyzer.lineage',
  repoScan: 'analyzer.repoScan',
  query: 'analyzer.query',
  /**
   * Script formatting, rendered by the Go side's `unisql-render`.
   *
   * Added to the contract together with the editor command that consumes it; the client only carries
   * the call, and the caller is the one that replaces the document with the result.
   */
  format: 'analyzer.format',
} as const;

export type MethodName = (typeof Methods)[keyof typeof Methods];

/**
 * Events the server pushes. Mirrors the contract's `events` list.
 *
 * Deliberately not `bridge.ready`: the analyzer is a separate process with its own vocabulary, and
 * reusing the bridge's event names would make one output channel impossible to read.
 */
export const Events = {
  ready: 'ready',
  log: 'log',
  progress: 'progress',
  diagnostics: 'diagnostics',
} as const;

export type EventName = (typeof Events)[keyof typeof Events];

/** Error codes the analyzer reports, plus the two the client raises locally. */
export const ErrorCodes = {
  parseError: 'PARSE_ERROR',
  unknownDialect: 'UNKNOWN_DIALECT',
  protocolMismatch: 'PROTOCOL_MISMATCH',
  tooLarge: 'TOO_LARGE',
  timeout: 'TIMEOUT',
  unknownMethod: 'UNKNOWN_METHOD',
  badRequest: 'BAD_REQUEST',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

// ---------------------------------------------------------------------------
// frames
// ---------------------------------------------------------------------------

/** One line of the request direction. */
export interface AnalyzerRequestFrame {
  readonly id: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/** The structured failure a response may carry instead of a result. */
export interface AnalyzerErrorPayload {
  readonly code: string;
  readonly message: string;
  /** Present when the server has a position for the failure (a parse error, for instance). */
  readonly range?: Range;
}

/** One line of the response direction. */
export interface AnalyzerResponseFrame {
  readonly id: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: AnalyzerErrorPayload;
}

/**
 * An unsolicited frame such as `ready`, `log` or `progress`.
 *
 * `event` is what the task book and the contract name it. `method` is accepted as an alias because
 * the bridge protocol calls the same slot `method`; tolerating both on the way in costs one line and
 * removes a whole class of "the Go side answered the other way round" debugging.
 */
export interface AnalyzerEventFrame {
  readonly type: 'event';
  readonly event: string;
  readonly params?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// payloads
// ---------------------------------------------------------------------------

/** A position in the text the client sent: 0-based, UTF-16 code units, exactly like LSP. */
export interface Position {
  readonly line: number;
  readonly character: number;
}

export interface Range {
  readonly start: Position;
  readonly end: Position;
}

/** `error` blocks a copy; `warning` is reported but does not by itself make a statement invalid. */
export type DiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint';

export interface Diagnostic {
  readonly severity: DiagnosticSeverity;
  /** One of {@link ErrorCodes}, or a semantic one such as `UNKNOWN_TABLE` / `AMBIGUOUS_COLUMN`. */
  readonly code: string;
  readonly message: string;
  readonly range: Range;
}

/** How a name became visible: a CTE, a temporary table, a derived table, an alias or a real table. */
export type RelationKind = 'cte' | 'temporary' | 'derived' | 'alias' | 'physical';

export interface ScopeColumn {
  readonly name: string;
  readonly type?: string;
  /** The comment the database reports for the column, when the catalog was pushed with one. */
  readonly comment?: string;
  readonly primaryKey?: boolean;
}

export interface Relation {
  readonly name: string;
  readonly kind: RelationKind;
  /** For `kind: "alias"`, the `schema.table` the alias stands for. */
  readonly aliasOf?: string | null;
  /** False when the column list is not trustworthy - a `*` over an unknown table, for instance. */
  readonly complete: boolean;
  readonly columns: readonly ScopeColumn[];
}

/** The relations visible to one statement, scoped by its range so another statement's names are not used. */
export interface StatementScope {
  readonly range: Range;
  readonly relations: readonly Relation[];
}

/** A physical table the script reads or writes; never a CTE, temporary table or derived table. */
export interface RequiredTable {
  readonly catalog?: string;
  readonly schema?: string;
  readonly table: string;
}

/** A lineage vertex. Kept permissive: the shape is refined by the Go side, not consumed in P0. */
export interface LineageNode {
  readonly id: string;
  readonly kind?: string;
  readonly name?: string;
  readonly [key: string]: unknown;
}

/** A directed lineage edge, `from` producing something `to` reads. */
export interface LineageEdge {
  readonly from: string;
  readonly to: string;
  readonly kind?: string;
  readonly [key: string]: unknown;
}

export interface Lineage {
  readonly nodes: readonly LineageNode[];
  readonly edges: readonly LineageEdge[];
}

/** One script in a repository scan. */
export interface RepoScanFile {
  readonly script: string;
  readonly path: string;
  readonly success: boolean;
  readonly errors?: readonly string[];
  readonly skipped: number;
  readonly edgeCount: number;
  readonly outputs?: readonly string[];
  readonly inputs?: readonly string[];
}

/** One node of the project-level lineage graph returned by `analyzer.repoScan`. */
export interface ProjectGraphNode {
  readonly id: string;
  readonly name: string;
  readonly schema?: string;
  /** `source` (external table), `model` (table produced by a script), `view` or `temp`. */
  readonly kind: 'source' | 'model' | 'view' | 'temp';
  /** Script that produces the table; absent for a source. */
  readonly producer?: string;
  /** Scripts that read the table as an input. */
  readonly consumers?: readonly string[];
}

/** One table-level edge of the project graph. */
export interface ProjectGraphEdge {
  readonly from: string;
  readonly to: string;
  /** Number of column-level edges behind this table dependency (may be 0). */
  readonly columnCount: number;
}

/** Project-level graph: resources across scripts and the table dependencies between them. */
export interface ProjectGraph {
  readonly nodes: readonly ProjectGraphNode[];
  readonly edges: readonly ProjectGraphEdge[];
}

/** Result of `analyzer.repoScan`. */
export interface RepoScanResult {
  readonly files: readonly RepoScanFile[];
  readonly durationMillis: number;
  readonly successCount: number;
  readonly errorCount: number;
  /** Project graph; absent when talking to an older analyzer. */
  readonly graph?: ProjectGraph;
}

/** Result of `analyzer.query`: table/column ids or file names, plus any column edges. */
export interface RepoQueryResult {
  readonly kind: string;
  readonly nodes: readonly string[];
  readonly edges: readonly LineageEdge[];
}

/** Result of `analyzer.analyze`. */
export interface AnalyzeResult {
  readonly textHash: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly scopes: readonly StatementScope[];
  readonly requires: readonly RequiredTable[];
  /** Absent when the server does not produce lineage yet. */
  readonly lineage?: Lineage;
}

/**
 * Result of `analyzer.validate`, which is syntax and dialect only.
 *
 * Unknown tables and columns are deliberately not reported: write-back SQL creates its table in the
 * same breath as it uses it, so a missing-catalog warning here would block the copy the user asked for.
 */
export interface ValidateResult {
  readonly valid: boolean;
  readonly diagnostics: readonly Diagnostic[];
}

/** One statement boundary. The range covers the statement body and stops before its separator. */
export interface SplitStatement {
  readonly range: Range;
}

export interface SplitResult {
  readonly statements: readonly SplitStatement[];
}

/** Result of `system.info`. */
export interface AnalyzerInfo {
  readonly name: string;
  readonly version: string;
  readonly protocolVersion: number;
  readonly dialects: readonly string[];
  readonly pid: number;
}

/** Result of `system.ping`. */
export interface PongResult {
  readonly pong: string;
}

/** Result of `analyzer.initialize`. */
export interface InitializeResult {
  readonly ready: boolean;
  readonly protocolVersion: number;
  readonly version: string;
  readonly dialects: readonly string[];
}

/** One table pushed with `catalog.upsert`. */
export interface CatalogTable {
  readonly catalog?: string;
  readonly schema?: string;
  readonly table: string;
  readonly columns: readonly CatalogColumn[];
}

export interface CatalogColumn {
  readonly name: string;
  readonly type?: string;
  readonly comment?: string;
  readonly primaryKey?: boolean;
}
