/**
 * The bridge wire protocol, mirrored from the Java side.
 *
 * Method names and payload shapes are duplicated deliberately rather than generated: the two
 * languages share no build step, and an explicit list is easier to audit than a code generator whose
 * output nobody reads. When a method is added on the Java side it must be added here too.
 */

/** Methods the extension can invoke. Mirrors `Protocol.java`. */
export const Methods = {
  // lifecycle
  ping: 'system.ping',
  info: 'system.info',
  systemConfigure: 'system.configure',
  shutdown: 'system.shutdown',

  // drivers
  driverList: 'driver.list',
  driverRegister: 'driver.register',
  driverUnregister: 'driver.unregister',

  // connections
  connectionOpen: 'connection.open',
  connectionTest: 'connection.test',
  connectionClose: 'connection.close',
  connectionList: 'connection.list',
  connectionBeginTransaction: 'connection.beginTransaction',
  connectionCommitTransaction: 'connection.commitTransaction',
  connectionRollbackTransaction: 'connection.rollbackTransaction',
  connectionTransactionStatus: 'connection.transactionStatus',

  // metadata
  metadataCapabilities: 'metadata.capabilities',
  metadataCatalogs: 'metadata.catalogs',
  metadataSchemas: 'metadata.schemas',
  metadataTableTypes: 'metadata.tableTypes',
  metadataTables: 'metadata.tables',
  metadataColumns: 'metadata.columns',
  metadataIndexes: 'metadata.indexes',
  metadataDdl: 'metadata.ddl',

  // queries
  queryExecute: 'query.execute',
  queryFetch: 'query.fetch',
  queryCancel: 'query.cancel',
  queryClose: 'query.close',
  queryList: 'query.list',
  queryExport: 'query.export',

  // health
  healthSnapshot: 'health.snapshot',
  healthSubscribe: 'health.subscribe',
  healthUnsubscribe: 'health.unsubscribe',
} as const;

export type MethodName = (typeof Methods)[keyof typeof Methods];

/** Events the bridge pushes. Mirrors the `Protocol.EVENT_*` constants. */
export const Events = {
  ready: 'bridge.ready',
  log: 'log',
  queryProgress: 'query.progress',
  healthMetrics: 'health.metrics',
} as const;

/** Error codes the bridge reports. */
export const ErrorCodes = {
  parse: 'PARSE_ERROR',
  invalidParams: 'INVALID_PARAMS',
  unknownMethod: 'UNKNOWN_METHOD',
  internal: 'INTERNAL_ERROR',
  driverNotFound: 'DRIVER_NOT_FOUND',
  driverLoadFailed: 'DRIVER_LOAD_FAILED',
  connectionFailed: 'CONNECTION_FAILED',
  connectionNotFound: 'CONNECTION_NOT_FOUND',
  transactionActive: 'TRANSACTION_ACTIVE',
  transactionNotFound: 'TRANSACTION_NOT_FOUND',
  transactionTimeout: 'TRANSACTION_TIMEOUT',
  unauthorized: 'UNAUTHORIZED',
  forbidden: 'FORBIDDEN',
  sql: 'SQL_ERROR',
  queryCancelled: 'QUERY_CANCELLED',
  queryNotFound: 'QUERY_NOT_FOUND',
  notFound: 'NOT_FOUND',
  unsupported: 'UNSUPPORTED',
  exportFailed: 'EXPORT_FAILED',
  io: 'IO_ERROR',
} as const;

// ---------------------------------------------------------------------------
// payloads
// ---------------------------------------------------------------------------

/** A JDBC driver the bridge can instantiate. */
export interface DriverInfo {
  driverClassName: string;
  displayName: string;
  version?: string;
  majorVersion: number;
  minorVersion: number;
  jdbcCompliant: boolean;
  sourceJar?: string;
}

export interface DriverFailure {
  jar?: string;
  driverClassName?: string;
  message: string;
}

export interface DriverRegistrationResult {
  jarPaths: string[];
  drivers: DriverInfo[];
  failures: DriverFailure[];
  /** Drivers whose backing jar changed; connections using them were closed. */
  staleDrivers: string[];
  requiresReconnect: boolean;
  closedConnections: string[];
}

export interface DriverListResult {
  jarPaths: string[];
  drivers: DriverInfo[];
  driverCount: number;
}

/**
 * Capability flags probed from `DatabaseMetaData`.
 *
 * This is the substitute for a dialect: the extension branches on what the database reports, never
 * on what brand it is.
 */
export interface DatabaseCapabilities {
  databaseProductName?: string;
  databaseProductVersion?: string;
  driverName?: string;
  driverVersion?: string;
  /** Quote character for identifiers, absent when the database cannot quote them at all. */
  identifierQuoteString?: string;
  catalogTerm?: string;
  schemaTerm?: string;
  catalogSeparator?: string;
  supportsCatalogs: boolean;
  supportsSchemas: boolean;
  /** The catalog this connection is pointed at, absent when the driver reports none. */
  currentCatalog?: string | null;
  storesUpperCaseIdentifiers: boolean;
  storesLowerCaseIdentifiers: boolean;
  storesMixedCaseIdentifiers: boolean;
  supportsMixedCaseQuotedIdentifiers: boolean;
  maxColumnNameLength: number;
  maxTableNameLength: number;
  supportsTransactions: boolean;
  supportsBatchUpdates: boolean;
  supportsSavepoints: boolean;
  supportsGetGeneratedKeys: boolean;
  supportsMultipleResultSets: boolean;
  supportsStoredProcedures: boolean;
  readOnly: boolean;
  /** Human-readable one-liner, e.g. `"SQLite 3.47.1 via SQLite JDBC 3.47.1.0"`. */
  description: string;
}

export interface ProbeResult {
  connectionId: string;
  driverClassName: string;
  connectMillis: number;
  capabilities: DatabaseCapabilities;
}

export interface TableInfo {
  name: string;
  /** The `TABLE_TYPE` label the driver used, e.g. `TABLE`, `VIEW`, `SYSTEM TABLE`. */
  type: string;
  catalog?: string;
  schema?: string;
  remarks?: string;
}

export interface ColumnInfo {
  name: string;
  typeName: string;
  /** Type with its length rendered in, e.g. `varchar(255)`. Computed by the bridge. */
  displayType: string;
  jdbcType: number;
  jdbcTypeName: string;
  size: number;
  decimalDigits?: number;
  nullable: boolean;
  nullableKnown: boolean;
  defaultValue?: string;
  remarks?: string;
  ordinal: number;
  primaryKey: boolean;
  autoIncrement: boolean;
  generated: boolean;
  columnDefinition?: string;
}

export interface IndexInfo {
  name: string;
  unique: boolean;
  type: number;
  typeName: string;
  ordinal: number;
  columnName?: string;
  ascending?: boolean;
  cardinality?: number;
}

/** Live counters for one connection pool. */
export interface PoolStats {
  profileId: string;
  maxSize: number;
  total: number;
  active: number;
  idle: number;
  waiting: number;
  created: number;
  destroyed: number;
  borrowed: number;
  borrowTimeouts: number;
  validationFailures: number;
  connectFailures: number;
  totalBorrowWaitMillis: number;
  maxBorrowWaitMillis: number;
  averageBorrowWaitMillis: number;
  utilisation: number;
  closed: boolean;
}

/** A connection the bridge currently holds open. */
export interface ConnectionSummary {
  connectionId: string;
  driverClassName: string;
  url: string;
  user?: string;
  uptimeMillis: number;
  idleMillis: number;
  capabilities: DatabaseCapabilities;
  pool: PoolStats;
}

/** JVM and bridge process facts, from `system.info`. */
export interface BridgeInfo {
  version: string;
  pid: number;
  javaVersion: string;
  javaVendor: string;
  javaHome: string;
  osName: string;
  osArch: string;
  defaultEncoding: string;
  maxHeapBytes: number;
  totalHeapBytes: number;
  freeHeapBytes: number;
  uptimeMillis: number;
  handlers: number;
  requestsHandled: number;
  requestFailures: number;
  activeRequests: number;
}

/** A column of a query result, read from `ResultSetMetaData`. */
export interface ResultColumnInfo {
  name: string;
  label: string;
  typeName: string;
  /** Type with its length rendered in, e.g. `varchar(255)`. Computed by the bridge. */
  displayType: string;
  jdbcType: number;
  jdbcTypeName: string;
  nullable: boolean;
  tableName?: string;
  schemaName?: string;
  catalogName?: string;
  /**
   * Comment attached to the column by the database, when it has one and the driver reports it.
   *
   * On many schemas this is the name people actually use while the physical name is an abbreviation,
   * which is why the grid shows it and exports can prefer it.
   */
  remarks?: string;
}

/**
 * A cell value as it crosses the protocol.
 *
 * Numbers that could not survive a round trip through an IEEE-754 double arrive as strings, so a
 * consumer must treat the two as interchangeable when displaying or exporting.
 */
export type CellValue = string | number | boolean | null | CellValue[];

export interface QueryExecuteResult {
  queryId: string;
  hasResultSet: boolean;
  columns?: ResultColumnInfo[];
  rows?: CellValue[][];
  offset?: number;
  totalRows?: number;
  /** True when reading stopped at the row ceiling rather than at the end of the data. */
  truncated?: boolean;
  truncatedAt?: number;
  /** Rows affected, for a statement that returned no result set. */
  updateCount?: number;
  elapsedMillis: number;
}

export interface QueryFetchResult {
  queryId: string;
  offset: number;
  rows: CellValue[][];
  totalRows: number;
}

export interface QueryExportResult {
  file: string;
  format: string;
  rows: number;
  bytes: number;
  elapsedMillis: number;
}

/**
 * Parameters for `query.export`.
 *
 * Mirrors `ExportHandlers.export` in the bridge. `quote` is the driver's identifier quote character:
 * the bridge quotes the identifiers it writes into generated `INSERT` statements with it, so a column
 * whose name needs quoting still loads back. `tableName` is taken verbatim, because the caller has
 * already quoted it for the same database.
 */
export interface QueryExportParams extends Record<string, unknown> {
  connectionId?: string;
  queryId?: string;
  sql?: string;
  format: string;
  filePath: string;
  tableName?: string;
  options?: Record<string, unknown>;
  /** The driver's identifier quote character, absent when the database cannot quote at all. */
  quote?: string;
}

export interface ProcessorUsage {
  heapUsed: number;
  heapCommitted: number;
  heapMax: number;
  heapUsedPercent: number;
  nonHeapUsed: number;
  nonHeapCommitted: number;
  metaspaceUsed: number;
}

/** Metrics for one connection pool, as pushed by the health subscription. */
export interface PoolSummary {
  connectionId: string;
  maxSize: number;
  total: number;
  active: number;
  idle: number;
  waiting: number;
  borrowed: number;
  borrowTimeouts: number;
  validationFailures: number;
  connectFailures: number;
  averageBorrowWaitMillis: number;
  utilisation: number;
  closed: boolean;
}

/** One spilled result held by the bridge. */
export interface CachedResultSummary {
  queryId: string;
  connectionId: string | null;
  rows: number;
  bytes: number;
  columns: number;
  ageMillis: number;
  idleMillis: number;
}

/** One statement the bridge has run recently, for the health report. */
export interface RecentStatement {
  timestamp: number;
  connectionId: string;
  /** Collapsed to one line and cut to a readable length by the bridge. */
  sql: string;
  elapsedMillis: number;
  /** Rows returned or affected; -1 when the statement failed before producing a count. */
  rows: number;
  succeeded: boolean;
}

/** One kind of metadata read, totalled over the session. */
export interface MetadataCallTotals {
  /** `tables`, `columns`, `schemas`, `indexes`, `ddl`, `catalogs`, `tableTypes`. */
  call: string;
  count: number;
  millis: number;
  averageMillis: number;
  failures: number;
}

/** One metadata read, with the object it was about. */
export interface MetadataCall {
  call: string;
  /** `schema.table`, or whichever of the two the read had. May be empty. */
  subject: string;
  connectionId: string;
  millis: number;
  succeeded: boolean;
}

/**
 * What the metadata reads have cost.
 *
 * Kept apart from the query timings because the expensive part of a slow screen is often not the
 * statement: on some drivers a table's columns or comments are read with a large catalog query, so the
 * SQL finishes in milliseconds while the introspection around it takes minutes.
 */
export interface MetadataMetrics {
  /** Totals per call, largest total first. */
  calls: MetadataCallTotals[];
  /** The slowest individual reads so far, heaviest first. */
  slowest: MetadataCall[];
}

/**
 * A point-in-time view of the bridge's operational state.
 *
 * Everything describes the JDBC layer and the bridge process. There are deliberately no database-side
 * figures - buffer pool hit rates and the like - because reaching those needs vendor-specific SQL,
 * which this project exists without.
 */
export interface HealthSnapshot {
  timestamp: number;
  uptimeMillis: number;
  memory: ProcessorUsage;
  garbageCollector: {
    collections: number;
    collectionTimeMillis: number;
    collectionTimePercent: number;
    collectors: { name: string; collections: number; collectionTimeMillis: number }[];
  };
  threads: { count: number; peak: number; daemon: number };
  server: {
    requestsHandled: number;
    requestFailures: number;
    activeRequests: number;
    handlers: number;
  };
  connections?: ConnectionSummary[];
  connectionCount: number;
  /** Compact per-connection totals; present on every push, unlike `connections`. */
  poolSummaries: PoolSummary[];
  cache: {
    storedResults: number;
    cachedBytes: number;
    maxCacheBytes: number;
    results: CachedResultSummary[];
  };
  queries: {
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
    storedResults: number;
    cachedBytes: number;
    maxCacheBytes: number;
    averageMillis: number;
    slowestMillis: number;
    slowestQuery?: string;
  };
  /**
   * The last few statements the bridge ran, newest first.
   *
   * Read from a full snapshot only: the periodic push leaves them out, because they are read once, when
   * somebody opens the report to find out what happened, and not on every tick.
   */
  recentStatements?: RecentStatement[];
  /**
   * Metadata costs, by call.
   *
   * Snapshot only, for the same reason as the statements: this is read when somebody opens the report to
   * find out why something was slow, not on every tick.
   */
  metadata?: MetadataMetrics;
}

/** Parses a duration into a compact, human-readable form. */
export function formatUptime(millis: number): string {
  const seconds = Math.floor(millis / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds % 60}s`;
  }
  return `${seconds}s`;
}

/**
 * Parameters for opening or testing a connection.
 *
 * Deliberately has no database type field: a profile is a driver class name plus a URL plus
 * credentials, which is everything the extension needs to reach a database it knows nothing about.
 */
export interface ConnectionProfileParams extends Record<string, unknown> {
  connectionId: string;
  driverClassName: string;
  url: string;
  user?: string;
  password?: string;
  properties?: Record<string, string>;
  poolSize?: number;
  connectTimeoutSeconds?: number;
  validationTimeoutSeconds?: number;
  maxLifetimeSeconds?: number;
  idleTimeoutSeconds?: number;
}
