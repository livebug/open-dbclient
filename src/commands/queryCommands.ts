import * as vscode from 'vscode';

import { Commands, Config, connectionDirective } from '../constants';import { Methods } from '../bridge/protocol';
import type { QueryExecuteResult } from '../bridge/protocol';
import { profileLabel, type ConnectionProfile } from '../model/ConnectionProfile';
import type { TableDetail } from '../model/tableDetails';
import type { DatabaseTreeNode, TableNode } from '../features/metadata-tree/nodeTypes';
import { qualifiedName } from '../features/metadata-tree/nodeTypes';
import type { HistoryNode } from '../features/history/HistoryTreeProvider';
import { isSqlDocument } from '../service/SqlEditorBinding';
import { VariablesView } from '../features/variables/VariablesView';
import {
  appliesTo,
  buildActionContext,
  expandAction,
  matchDdlQuery,
  parseActions,
  parseDdlQueries,
  unresolvedPlaceholders,
} from '../sql/actionTemplate';
import { ResultPanel } from '../features/result-writeback/ResultPanel';
import { metadataQueryExamples, parseMetadataQueries } from '../sql/metadataQueries';
import {
  isDestructive,
  resolveStatementToRun,
  splitStatements,
} from '../util/sqlStatementParser';
import { describeError, log, summarizeSql } from '../util/logger';
import { t } from '../util/i18n';
import type { CommandDependencies } from './types';

/** Commands that run statements and inspect schema. */
export function registerQueryCommands(dependencies: CommandDependencies): vscode.Disposable[] {
  const register = (command: string, handler: (...args: unknown[]) => unknown): vscode.Disposable =>
    vscode.commands.registerCommand(command, handler);

  return [
    register(Commands.openQuery, (node) => openQuery(dependencies, node)),
    register(Commands.runQuery, () => runFromEditor(dependencies, false)),
    register(Commands.runStatement, (range) =>
      runSingleStatement(dependencies, range as vscode.Range | undefined),
    ),
    register(Commands.runAllQueries, () => runFromEditor(dependencies, true)),
    register(Commands.runQueryFromTree, (node) => runTablePreview(dependencies, asNode(node))),
    register(Commands.runCustomAction, (node) => runCustomAction(dependencies, asNode(node))),
    register(Commands.cancelQuery, () => cancelCurrent(dependencies)),
    register(Commands.exportResult, () => exportFromEditor(dependencies)),
    register(Commands.exportTable, (node) => exportTable(dependencies, asNode(node))),
    register(Commands.viewColumns, (node) => showColumns(dependencies, asNode(node))),
    register(Commands.viewIndexes, (node) => showIndexes(dependencies, asNode(node))),
    register(Commands.generateDdl, (node) => showDdl(dependencies, asNode(node))),
    register(Commands.refreshAll, () => refreshSchemaCache(dependencies)),
    register(Commands.refreshMetadataCache, () => refreshSchemaCache(dependencies)),
    register(Commands.installMetadataQueries, () => installMetadataQueries()),
    register(Commands.insertHistoryEntry, (node) => insertHistory(asHistoryNode(node))),
    register(Commands.deleteHistoryEntry, (node) =>
      deleteHistory(dependencies, asHistoryNode(node)),
    ),
    register(Commands.clearHistory, () => clearHistory(dependencies)),
  ];
}

/**
 * Drops every cached schema listing and repaints.
 *
 * Two commands, one behaviour: `refreshAll` is the button in the connections view's title bar and
 * `refreshMetadataCache` is the palette command. Registered from one function because the two are one job -
 * the manifest having offered two entry points is not a reason for them to drift apart, and a contributed
 * command with no handler at all is a button that answers "command not found".
 *
 * Both caches describe the same schema and go stale for the same reasons, so refreshing one without the
 * other would leave completion offering tables that no longer exist. Nothing here reconnects: this is for a
 * schema that changed underneath a connection that is still fine.
 */
function refreshSchemaCache(dependencies: CommandDependencies): void {
  dependencies.metadataCache.invalidate();
  dependencies.tree.refresh();
  void vscode.window.showInformationMessage(t('Schema information refreshed.'));
}

function asNode(value: unknown): DatabaseTreeNode | undefined {
  return typeof value === 'object' && value !== null && 'kind' in value
    ? (value as DatabaseTreeNode)
    : undefined;
}

/**
 * Writes the example metadata queries into the user's settings.
 *
 * Offered rather than made the default: replacing the source of every tree on every PostgreSQL-compatible
 * connection is a large change to make on somebody's behalf, and the rules are dialect SQL that the user
 * should be able to read before it applies to them.
 */
async function installMetadataQueries(): Promise<void> {
  const configuration = vscode.workspace.getConfiguration();
  const existing = configuration.get<unknown>(Config.metadataQueries);
  const current = Array.isArray(existing) ? existing : [];
  const { queries } = parseMetadataQueries(current);

  const examples = metadataQueryExamples().filter(
    (example) => !queries.some((rule) => rule.id === example.id),
  );
  if (examples.length === 0) {
    void vscode.window.showInformationMessage(
      t('The example metadata queries are already configured.'),
    );
    return;
  }

  const confirmed = await vscode.window.showInformationMessage(
    t(
      "Add {0} example metadata query rule(s) to your user settings? They answer the tree's schema and table reads for PostgreSQL-compatible connections with information_schema instead of the driver, which is usually much faster.",
      examples.length,
    ),
    { modal: true },
    t('Add'),
  );
  if (confirmed !== t('Add')) {
    return;
  }

  // User settings rather than workspace: what a driver does is a property of the driver, not of the folder
  // that happens to be open.
  await configuration.update(
    Config.metadataQueries,
    [...current, ...examples],
    vscode.ConfigurationTarget.Global,
  );
  log.info(t('Added {0} example metadata query rule(s) to the user settings', examples.length));

  const open = await vscode.window.showInformationMessage(
    t('Added {0} example metadata query rule(s).', examples.length),
    t('Open Settings'),
  );
  if (open === t('Open Settings')) {
    await vscode.commands.executeCommand('workbench.action.openSettings', Config.metadataQueries);
  }
}

/**
 * Narrowing for query-history items.
 *
 * These are a different shape from tree nodes and carry no `kind`, so reusing `asNode` for them
 * silently produced `undefined` and the commands returned without doing anything at all.
 */
function asHistoryNode(value: unknown): HistoryNode | undefined {
  return typeof value === 'object' && value !== null && 'entry' in value
    ? (value as HistoryNode)
    : undefined;
}

// ---------------------------------------------------------------------------
// running statements
// ---------------------------------------------------------------------------

/** Creates a SQL file already attached to a connection. */
async function openQuery(
  dependencies: CommandDependencies,
  node: unknown,
): Promise<void> {
  const target = asNode(node);
  let profile: ConnectionProfile | undefined;

  if (target?.kind === 'connection') {
    profile = target.profile;
  } else {
    const options = dependencies.store.list().map((candidate) => ({
      label: profileLabel(candidate),
      description: candidate.url,
      profile: candidate,
    }));
    if (options.length === 0) {
      void vscode.window.showInformationMessage(t('Add a connection first.'));
      return;
    }
    profile = options.length === 1
      ? options[0].profile
      : (await vscode.window.showQuickPick(options, { title: t('Connection') }))?.profile;
  }
  if (!profile) {
    return;
  }

  const document = await vscode.workspace.openTextDocument({
    language: 'sql',
    content: `${connectionDirective(profile.name)}\n\nSELECT 1;\n`,
  });
  await vscode.window.showTextDocument(document);
}

/** Runs the selection, or the statement under the cursor, or the whole script. */
async function runFromEditor(
  dependencies: CommandDependencies,
  wholeScript: boolean,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !isSqlDocument(editor.document)) {
    void vscode.window.showInformationMessage(t('Open a SQL file to run a query.'));
    return;
  }

  const profile = await resolveProfile(dependencies, editor.document);
  if (!profile) {
    return;
  }

  await ensureConnected(dependencies, profile);

  if (wholeScript) {
    const statements = splitStatements(editor.document.getText());
    if (statements.length === 0) {
      void vscode.window.showInformationMessage(t('There is nothing to run.'));
      return;
    }
    if (statements.length > 1) {
      const confirmed = await vscode.window.showWarningMessage(
        t('Run all {0} statements?', statements.length),
        { modal: true },
        t('Run All'),
      );
      if (confirmed !== t('Run All')) {
        return;
      }
    }
    for (const statement of statements) {
      if (!(await confirmIfDestructive(statement.text))) {
        return;
      }
      await execute(dependencies, editor, profile, statement.text);
    }
    return;
  }

  const selection = {
    isEmpty: editor.selection.isEmpty,
    start: editor.document.offsetAt(editor.selection.start),
    end: editor.document.offsetAt(editor.selection.end),
  };
  const sql = resolveStatementToRun(
    editor.document.getText(),
    selection,
    editor.document.offsetAt(editor.selection.active),
  );

  if (!sql) {
    void vscode.window.showInformationMessage(t('There is no statement at the cursor.'));
    return;
  }
  if (!(await confirmIfDestructive(sql))) {
    return;
  }
  await execute(dependencies, editor, profile, sql);
}

/**
 * Runs one statement identified by an explicit range.
 *
 * Used by the code lens above each statement. The range is carried by the lens rather than derived
 * from the cursor, because between drawing the lens and clicking it the user may have moved the
 * cursor elsewhere, and running a statement other than the one clicked would be indefensible.
 */
async function runSingleStatement(
  dependencies: CommandDependencies,
  range: vscode.Range | undefined,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !isSqlDocument(editor.document) || !range) {
    return;
  }

  const profile = await resolveProfile(dependencies, editor.document);
  if (!profile) {
    return;
  }
  await ensureConnected(dependencies, profile);

  const sql = editor.document.getText(range);
  if (!sql.trim()) {
    return;
  }
  if (!(await confirmIfDestructive(sql))) {
    return;
  }
  await execute(dependencies, editor, profile, sql);
}

/** Runs a statement and routes the outcome into the result panel. */async function execute(
  dependencies: CommandDependencies,
  editor: vscode.TextEditor,
  profile: ConnectionProfile,
  rawSql: string,
): Promise<void> {
  // Parameters are resolved here rather than at each call site, so the code lens, the keybinding and
  // "Run again" all behave the same way. Re-running therefore picks up edits to the values.
  const resolved = dependencies.variables.resolve(rawSql);
  if (resolved.missing.length > 0) {
    // Placeholders without a value are left in the statement rather than blanked out, and the run is
    // refused: sending `> ` to a database would either fail confusingly or query something else.
    void VariablesView.reveal();
    void vscode.window.showWarningMessage(
      t(
        'Fill in {0} before running this statement.',
        resolved.missing.map((name) => `\${${name}}`).join(', '),
      ),
    );
    return;
  }
  const sql = resolved.sql;

  const panel = await ResultPanel.show({
    key: `${profile.id}:${editor.document.uri.toString()}`,
    title: t('Result - {0}', profileLabel(profile)),
    extensionUri: dependencies.extensionUri,
    bridge: dependencies.bridge,
    connections: dependencies.connections,
    exportService: dependencies.exportService,
    // Only reached when the user asks for a statement that has to identify a row: the grid reads a
    // table's key lazily rather than on every result.
    metadata: dependencies.metadata,
    virtualDocuments: dependencies.virtualDocuments,
    // The statement gate. Undefined when the analyzer is off, which the gate reads as "no opinion".
    analyzer: dependencies.analyzer,
    onRerun: async () => {
      // Re-resolved from the raw statement so an edited variable value is picked up by "Run again".
      await execute(dependencies, editor, profile, rawSql);
    },
  });
  const queryId = nextQueryId();
  panel.setRunning(sql, profileLabel(profile), queryId);

  // Logged before the request rather than after the result, because the useful moment is while the
  // statement is still running: that is when the question "what is it doing?" gets asked. The raw
  // statement is logged so a token that arrived through a variable never reaches the output channel.
  log.info(`Running on '${profileLabel(profile)}': ${summarizeSql(rawSql)}`);

  const startedAt = Date.now();
  try {
    const result = await dependencies.bridge.request<QueryExecuteResult>(
      Methods.queryExecute,
      {
        connectionId: profile.id,
        sql,
        // Supplied by the caller so that cancellation has something to name while the statement is
        // still executing. The bridge only generates an identifier when none is provided.
        queryId,
        // How much of a result is materialised. Exports deliberately ignore this and stream the whole
        // table, so the ceiling only bounds what the grid holds.
        maxRows: vscode.workspace.getConfiguration().get<number>(Config.maxRows, 100_000),
        pageSize: vscode.workspace.getConfiguration().get<number>(Config.fetchSize, 200),
        fetchSize: vscode.workspace.getConfiguration().get<number>(Config.fetchSize, 200),
        // A column's comment is a metadata round trip per table in the result, and on the slow drivers this
        // project is aimed at that call is the expensive part. The panel shows them, so it asks; the reads
        // behind the tree do not, and neither does anything else that never displays a header.
        columnRemarks: columnRemarks(),
      },
      // A query has no deadline: it is the user's to cancel, and imposing a timeout would abort
      // legitimate long-running work with no way to opt out.
      { timeoutMs: 0 },
    );

    dependencies.history.record({
      // The statement as the user wrote it, with `${NAME}` intact: history is written to disk, and the
      // resolved SQL can contain a token or a password that must not be persisted in clear text.
      sql: rawSql,
      connectionId: profile.id,
      connectionName: profileLabel(profile),
      elapsedMillis: result.elapsedMillis,
      succeeded: true,
      rowCount: result.hasResultSet ? result.totalRows : result.updateCount,
    });

    if (result.hasResultSet) {
      panel.setResult(result, sql, profileLabel(profile));
    } else {
      panel.setUpdate(result.updateCount ?? 0, result.elapsedMillis, sql, profileLabel(profile));
    }

    log.info(
      t(
        "Finished in {0} ms on '{1}': {2}",
        result.elapsedMillis,
        profileLabel(profile),
        result.hasResultSet
          ? t('{0} row(s)', (result.totalRows ?? 0).toLocaleString())
          : t('{0} row(s) affected', result.updateCount ?? 0),
      ),
    );

    // A statement that changed the schema invalidates what the tree is showing, and the completion
    // cache too: without that, a table created by this statement is not suggested until the cache is
    // refreshed by hand.
    if (/\b(create|drop|alter|rename)\b/i.test(sql)) {
      dependencies.tree.invalidateTableListings(profile.id);
      dependencies.metadataCache.invalidate(profile.id);
    }
  } catch (error) {
    dependencies.history.record({
      sql: rawSql,
      connectionId: profile.id,
      connectionName: profileLabel(profile),
      elapsedMillis: Date.now() - startedAt,
      succeeded: false,
      errorMessage: describeError(error),
    });
    panel.setError(error, sql, profileLabel(profile));
  }
}

/**
 * Runs a dialect-free "show me this table" query.
 *
 * The statement is plain `SELECT * FROM <table>` with a row ceiling applied at the protocol level via
 * `maxRows`. Every alternative - `LIMIT`, `TOP`, `ROWNUM` - would be a dialect, and the ceiling is
 * already expressible in standard JDBC, so none of them are needed.
 */
async function runTablePreview(
  dependencies: CommandDependencies,
  node: DatabaseTreeNode | undefined,
): Promise<void> {
  if (node?.kind !== 'table' && node?.kind !== 'view') {
    return;
  }
  const table = node as TableNode;

  const profile = dependencies.store.find(table.connectionId);
  if (!profile) {
    void vscode.window.showErrorMessage(t('The connection for this table is no longer saved.'));
    return;
  }

  await ensureConnected(dependencies, profile);

  const sql = `SELECT * FROM ${tableSqlName(dependencies, profile.id, table)}`;

  const limit = vscode.workspace.getConfiguration().get<number>(Config.fetchSize, 200);
  const panel = await ResultPanel.show({
    key: `${profile.id}:table:${qualifiedName(table.catalog, table.schema, table.table.name)}`,
    title: `${table.table.name}`,
    extensionUri: dependencies.extensionUri,
    bridge: dependencies.bridge,
    connections: dependencies.connections,
    exportService: dependencies.exportService,
    // Only reached when the user asks for a statement that has to identify a row: the grid reads a
    // table's key lazily rather than on every result.
    metadata: dependencies.metadata,
    virtualDocuments: dependencies.virtualDocuments,
    // The statement gate. Undefined when the analyzer is off, which the gate reads as "no opinion".
    analyzer: dependencies.analyzer,
    onRerun: async () => {
      await runTablePreview(dependencies, node);
    },
  });
  const queryId = nextQueryId();
  panel.setRunning(sql, profileLabel(profile), queryId);
  log.info(`Running on '${profileLabel(profile)}': ${summarizeSql(sql)}`);

  try {
    const result = await dependencies.bridge.request<QueryExecuteResult>(
      Methods.queryExecute,
      { connectionId: profile.id, sql, queryId, maxRows: limit, pageSize: limit, columnRemarks: columnRemarks() },
      { timeoutMs: 0 },
    );
    panel.setResult(result, sql, profileLabel(profile));
    log.info(
      t(
        "Finished in {0} ms on '{1}': {2}",
        result.elapsedMillis,
        profileLabel(profile),
        t('{0} row(s)', (result.totalRows ?? 0).toLocaleString()),
      ),
    );
  } catch (error) {
    panel.setError(error, sql, profileLabel(profile));
    log.warn(
      t(
        "Failed on '{0}': {1} - {2}",
        profileLabel(profile),
        summarizeSql(sql),
        describeError(error),
      ),
    );
  }
}

/**
 * Runs a user-defined SQL action against the node it was invoked on.
 *
 * The statement is opened in a real, bound editor rather than executed invisibly. That costs one
 * document and buys three things: the user sees exactly what ran, can correct it and run it again,
 * and the result panel needs no second code path for a source that is not an editor.
 */
async function runCustomAction(
  dependencies: CommandDependencies,
  node: DatabaseTreeNode | undefined,
): Promise<void> {
  const target = actionTargetOf(node);
  if (!target) {
    return;
  }

  const parsed = parseActions(
    vscode.workspace.getConfiguration().get<unknown>(Config.customActions),
  );
  for (const problem of parsed.problems) {
    log.warn(t('Custom action definition ignored: {0}', problem));
  }

  const applicable = parsed.actions.filter((action) => appliesTo(action, target.kind));
  if (applicable.length === 0) {
    const action = await vscode.window.showInformationMessage(
      parsed.actions.length === 0
        ? t('No custom actions are defined yet.')
        : t(
            'None of the {0} custom action(s) applies to a {1}.',
            parsed.actions.length,
            target.kind,
          ),
      t('Open Settings'),
    );
    if (action === t('Open Settings')) {
      await vscode.commands.executeCommand('workbench.action.openSettings', Config.customActions);
    }
    return;
  }

  const subject = target.column ? `${target.table}.${target.column}` : target.table;
  const picked =
    applicable.length === 1
      ? applicable[0]
      : (
          await vscode.window.showQuickPick(
            applicable.map((action) => ({
              label: action.icon ? `${action.icon} ${action.label}` : action.label,
              description: action.description,
              detail: action.sql,
              action,
            })),
            { title: t('Run an action on {0}', subject), matchOnDescription: true, matchOnDetail: true },
          )
        )?.action;
  if (!picked) {
    return;
  }

  const profile = dependencies.store.find(target.connectionId);
  if (!profile) {
    void vscode.window.showErrorMessage(t('The connection for this object is no longer saved.'));
    return;
  }
  await ensureConnected(dependencies, profile);

  const quote = dependencies.connections.capabilities(profile.id)?.identifierQuoteString;
  const context = buildActionContext({
    catalog: target.catalog,
    schema: target.schema,
    table: target.table,
    column: target.column,
    remark: target.remark,
    details: target.details,
    connectionName: profileLabel(profile),
    quote,
    // The action runs against the table the tree is showing; on a driver that reads inside catalogs
    // the catalog has to be part of the name, or it names a same-named table in the connected database.
    includeCatalog: dependencies.connections.capabilities(profile.id)?.supportsCatalogs === true,
  });

  const unresolved = unresolvedPlaceholders(picked.sql, context);
  if (unresolved.length > 0) {
    void vscode.window.showWarningMessage(
      t(
        "The action '{0}' uses {1}, which is not available on a {2}.",
        picked.label,
        unresolved.join(', '),
        target.kind,
      ),
    );
    return;
  }

  const sql = expandAction(picked.sql, context);
  const document = await vscode.workspace.openTextDocument({
    language: 'sql',
    content: `${connectionDirective(profile.name)}\n\n${sql}\n`,
  });
  const editor = await vscode.window.showTextDocument(document, { preview: false });

  if (!(await confirmIfDestructive(sql))) {
    return;
  }
  await execute(dependencies, editor, profile, sql);
}

/** What a node offers to an action template, or undefined for a node actions do not apply to. */
function actionTargetOf(node: DatabaseTreeNode | undefined):
  | {
      kind: 'table' | 'view' | 'column';
      connectionId: string;
      catalog?: string;
      schema?: string;
      table: string;
      column?: string;
      /**
       * The comment of whatever the action runs on: the table's, or the column's for a column node.
       *
       * Carried on the target rather than looked up later because the tree already read it, and a second
       * round trip to fetch something the user can see on screen would be a strange way to spend a query.
       */
      remark?: string;
      /** The extra fields the metadata rule returned for the table. */
      details?: readonly TableDetail[];
    }
  | undefined {
  if (!node) {
    return undefined;
  }
  switch (node.kind) {
    case 'table':
    case 'view':
      return {
        kind: node.kind,
        connectionId: node.connectionId,
        catalog: node.catalog,
        schema: node.schema,
        table: node.table.name,
        remark: node.table.remarks,
        details: node.table.details,
      };
    case 'column':
      return {
        kind: 'column',
        connectionId: node.connectionId,
        catalog: node.catalog,
        schema: node.schema,
        table: node.table,
        column: node.column.name,
        remark: node.column.remarks,
        details: node.details,
      };
    default:
      return undefined;
  }
}

async function cancelCurrent(dependencies: CommandDependencies): Promise<void> {  const editor = vscode.window.activeTextEditor;
  const profile = editor ? await resolveProfile(dependencies, editor.document) : undefined;
  if (!profile) {
    void vscode.window.showInformationMessage(t('No connection is associated with this editor.'));
    return;
  }

  const queryId = ResultPanel.runningQueryIdFor(profile.id);
  if (!queryId) {
    void vscode.window.showInformationMessage(t('No statement is currently running.'));
    return;
  }

  try {
    await dependencies.bridge.request(Methods.queryCancel, { queryId });
    log.info(t("Cancellation requested for '{0}'", queryId));
  } catch (error) {
    void vscode.window.showErrorMessage(
      t('Could not cancel the statement: {0}', describeError(error)),
    );
  }
}

/** A client-side query identifier, unique within this session. */
let querySequence = 0;
function nextQueryId(): string {
  querySequence++;
  return `q${Date.now().toString(36)}-${querySequence}`;
}

// ---------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------

async function exportFromEditor(dependencies: CommandDependencies): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !isSqlDocument(editor.document)) {
    void vscode.window.showInformationMessage(t('Open a SQL file to export a query.'));
    return;
  }

  const profile = await resolveProfile(dependencies, editor.document);
  if (!profile) {
    return;
  }

  const selection = {
    isEmpty: editor.selection.isEmpty,
    start: editor.document.offsetAt(editor.selection.start),
    end: editor.document.offsetAt(editor.selection.end),
  };
  const sql = resolveStatementToRun(
    editor.document.getText(),
    selection,
    editor.document.offsetAt(editor.selection.active),
  );
  if (!sql) {
    void vscode.window.showInformationMessage(t('There is no statement to export.'));
    return;
  }

  await ensureConnected(dependencies, profile);

  const resolved = dependencies.variables.resolve(sql);
  if (resolved.missing.length > 0) {
    void VariablesView.reveal();
    void vscode.window.showWarningMessage(
      t(
        'Fill in {0} before exporting this statement.',
        resolved.missing.map((name) => `\${${name}}`).join(', '),
      ),
    );
    return;
  }

  await dependencies.exportService.exportResult({
    connectionId: profile.id,
    sql: resolved.sql,
    suggestedName: profile.name.replace(/[^\w.-]+/g, '_') || 'export',
    identifierQuote: dependencies.connections.capabilities(profile.id)?.identifierQuoteString,
  });
}

async function exportTable(
  dependencies: CommandDependencies,
  node: DatabaseTreeNode | undefined,
): Promise<void> {
  if (node?.kind !== 'table' && node?.kind !== 'view') {
    return;
  }
  const table = node as TableNode;
  const profile = dependencies.store.find(table.connectionId);
  if (!profile) {
    void vscode.window.showErrorMessage(t('The connection for this table is no longer saved.'));
    return;
  }

  await ensureConnected(dependencies, profile);
  const qualified = tableSqlName(dependencies, profile.id, table);

  await dependencies.exportService.exportResult({
    connectionId: profile.id,
    sql: `SELECT * FROM ${qualified}`,
    suggestedName: table.table.name,
    // The INSERT statements name the table themselves; the same qualified name keeps the export
    // pointed at the table the user right-clicked rather than at a same-named one.
    tableName: qualified,
    identifierQuote: dependencies.connections.capabilities(profile.id)?.identifierQuoteString,
  });
}

// ---------------------------------------------------------------------------
// schema inspection
// ---------------------------------------------------------------------------

async function showColumns(
  dependencies: CommandDependencies,
  node: DatabaseTreeNode | undefined,
): Promise<void> {
  if (node?.kind !== 'table' && node?.kind !== 'view') {
    return;
  }
  const table = node as TableNode;
  try {
    const columns = await dependencies.metadata.columns({
      connectionId: table.connectionId,
      catalog: table.catalog,
      schema: table.schema,
      table: table.table.name,
      connectionName: dependencies.connections.displayNameOf(table.connectionId),
      url: dependencies.connections.urlOf(table.connectionId),
    });

    const path = qualifiedName(table.catalog, table.schema, table.table.name);
    const lines = [
      t('-- Columns of {0}', path),
      '',
      `${'#'.padEnd(5)}${t('Name').padEnd(34)}${t('Type').padEnd(26)}${t('Null').padEnd(7)}${t('Key').padEnd(5)}${t('Default')}`,
      '-'.repeat(100),
    ];
    for (const column of columns) {
      lines.push(
        String(column.ordinal).padEnd(5) +
          column.name.padEnd(34) +
          column.displayType.padEnd(26) +
          (column.nullableKnown ? (column.nullable ? t('YES') : t('NO')) : '?').padEnd(7) +
          (column.primaryKey ? 'PK' : '').padEnd(5) +
          (column.defaultValue ?? ''),
      );
      if (column.remarks) {
        lines.push(`${' '.repeat(5)}-- ${column.remarks}`);
      }
    }
    if (columns.length === 0) {
      lines.push(t('-- The driver reported no columns.'));
    }

    await dependencies.virtualDocuments.show(`${path}.columns`, 'sql', lines.join('\n'));
  } catch (error) {
    void vscode.window.showErrorMessage(t('Could not read columns: {0}', describeError(error)));
  }
}

async function showIndexes(
  dependencies: CommandDependencies,
  node: DatabaseTreeNode | undefined,
): Promise<void> {
  if (node?.kind !== 'table') {
    return;
  }
  const table = node as TableNode;
  try {
    const indexes = await dependencies.metadata.indexes({
      connectionId: table.connectionId,
      catalog: table.catalog,
      schema: table.schema,
      table: table.table.name,
      connectionName: dependencies.connections.displayNameOf(table.connectionId),
      url: dependencies.connections.urlOf(table.connectionId),
    });

    const grouped = new Map<string, typeof indexes>();
    for (const index of indexes) {
      const key = index.name || t('(unnamed)');
      grouped.set(key, [...(grouped.get(key) ?? []), index]);
    }

    const path = qualifiedName(table.catalog, table.schema, table.table.name);
    const lines = [t('-- Indexes of {0}', path), ''];
    for (const [name, members] of grouped) {
      const sorted = [...members].sort((a, b) => a.ordinal - b.ordinal);
      const columns = sorted.map((member) => member.columnName ?? '?').join(', ');
      lines.push(`${sorted[0].unique ? 'UNIQUE ' : ''}${name} (${columns})  [${sorted[0].typeName}]`);
    }
    if (indexes.length === 0) {
      lines.push(t('-- The driver reported no indexes.'));
    }

    await dependencies.virtualDocuments.show(`${path}.indexes`, 'sql', lines.join('\n'));
  } catch (error) {
    void vscode.window.showErrorMessage(t('Could not read indexes: {0}', describeError(error)));
  }
}

/**
 * Shows the DDL for a table.
 *
 * A user-written query takes precedence over the built-in generator whenever one matches the
 * connection. The generator reconstructs a `CREATE TABLE` from JDBC metadata, which cannot see storage
 * clauses or types the driver reports as `OTHER`; a database that can describe its own tables does it
 * better, and for several databases that is the only way to get a usable answer at all.
 */
async function showDdl(
  dependencies: CommandDependencies,
  node: DatabaseTreeNode | undefined,
): Promise<void> {
  if (node?.kind !== 'table' && node?.kind !== 'view') {
    return;
  }
  const table = node as TableNode;
  const path = qualifiedName(table.catalog, table.schema, table.table.name);

  try {
    const profile = dependencies.store.find(table.connectionId);
    const rule = profile ? matchDdlQuery(profile.url, ddlQueryRules()) : undefined;
    if (profile && rule) {
      await showDdlFromQuery(dependencies, table, profile, path, rule);
      return;
    }

    const ddl = await dependencies.metadata.ddl({
      connectionId: table.connectionId,
      catalog: table.catalog,
      schema: table.schema,
      table: table.table.name,
    });
    await dependencies.virtualDocuments.show(`${path}`, 'sql', ddl);
  } catch (error) {
    void vscode.window.showErrorMessage(t('Could not generate DDL: {0}', describeError(error)));
  }
}

/**
 * Whether the bridge should read column comments for a result it is about to return.
 *
 * Read at call time rather than cached, like every other setting in this file: turning it off should take
 * effect on the next query, not the next window.
 */
function columnRemarks(): boolean {
  return vscode.workspace.getConfiguration().get<boolean>(Config.resultColumnRemarks, true);
}

/** The configured DDL queries, with anything unusable reported once. */
function ddlQueryRules(): ReturnType<typeof parseDdlQueries>['queries'] {  const parsed = parseDdlQueries(
    vscode.workspace.getConfiguration().get<unknown>(Config.ddlQueries),
  );
  for (const problem of parsed.problems) {
    log.warn(t('DDL query definition ignored: {0}', problem));
  }
  return parsed.queries;
}

/**
 * Runs a user-written DDL query and shows whatever came back.
 *
 * The result is shown as the database returned it rather than reinterpreted, because there is no
 * useful generalisation: `DESC` answers with rows and columns, and a function like
 * `pg_get_tabledef` answers with one long string. A single cell is opened as text, since a
 * multi-kilobyte `CREATE TABLE` inside a grid cell has to be double-clicked before it can be read.
 */
async function showDdlFromQuery(
  dependencies: CommandDependencies,
  table: TableNode,
  profile: ConnectionProfile,
  path: string,
  rule: { id: string; sql: string },
): Promise<void> {
  await ensureConnected(dependencies, profile);

  const quote = dependencies.connections.capabilities(profile.id)?.identifierQuoteString;
  const context = buildActionContext({
    catalog: table.catalog,
    schema: table.schema,
    table: table.table.name,
    remark: table.table.remarks,
    details: table.table.details,
    connectionName: profileLabel(profile),
    quote,
    // Same rule as a custom action: the catalog belongs in the name only when the driver reads inside
    // catalogs, so a MySQL `SHOW CREATE TABLE` names the table the tree is showing.
    includeCatalog: dependencies.connections.capabilities(profile.id)?.supportsCatalogs === true,
  });

  const unresolved = unresolvedPlaceholders(rule.sql, context);
  if (unresolved.length > 0) {
    void vscode.window.showWarningMessage(
      t(
        "The DDL query '{0}' uses {1}, which is not available for this table.",
        rule.id,
        unresolved.join(', '),
      ),
    );
    return;
  }

  const sql = expandAction(rule.sql, context);
  const queryId = nextQueryId();
  log.info(
    t(
      "Reading the DDL of '{0}' on '{1}' with {2}: {3}",
      path,
      profileLabel(profile),
      rule.id,
      summarizeSql(sql),
    ),
  );

  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: t('Reading the DDL of {0}', path) },
    () =>
      dependencies.bridge.request<QueryExecuteResult>(
        Methods.queryExecute,
        {
          connectionId: profile.id,
          sql,
          queryId,
          // These statements describe a table, so their result is small by construction; a ceiling
          // would only be a way to truncate the answer.
          maxRows: 0,
          pageSize: vscode.workspace.getConfiguration().get<number>(Config.fetchSize, 200),
          fetchSize: vscode.workspace.getConfiguration().get<number>(Config.fetchSize, 200),
          // The result of `DESC` or a privilege check is a grid a user reads, so it gets the same
          // treatment as any other result rather than being a special case to remember.
          columnRemarks: columnRemarks(),
        },
        { timeoutMs: 0 },
      ),
  );

  const single =
    result.hasResultSet && result.totalRows === 1 && (result.columns ?? []).length === 1
      ? result.rows?.[0]?.[0]
      : undefined;

  if (typeof single === 'string' && single.trim() !== '') {
    // The statement is shown alongside the result, so a surprising answer can be traced back to the
    // query that produced it without guessing which rule matched.
    await dependencies.virtualDocuments.show(
      `${path}`,
      'sql',
      `-- ${rule.id}: ${sql}\n\n${single}`,
    );
    await releaseResult(dependencies, result.queryId ?? queryId);
    return;
  }

  const panel = await ResultPanel.show({
    key: `${profile.id}:ddl:${path}`,
    title: t('DDL - {0}', table.table.name),
    extensionUri: dependencies.extensionUri,
    bridge: dependencies.bridge,
    connections: dependencies.connections,
    exportService: dependencies.exportService,
    // Only reached when the user asks for a statement that has to identify a row: the grid reads a
    // table's key lazily rather than on every result.
    metadata: dependencies.metadata,
    virtualDocuments: dependencies.virtualDocuments,
    // The statement gate. Undefined when the analyzer is off, which the gate reads as "no opinion".
    analyzer: dependencies.analyzer,
    onRerun: async () => {
      await showDdl(dependencies, table);
    },
  });
  panel.setRunning(sql, profileLabel(profile));
  panel.setResult(result, sql, profileLabel(profile));
}

/** Frees a cached result that nobody is going to page through. */
async function releaseResult(dependencies: CommandDependencies, queryId: string): Promise<void> {
  try {
    await dependencies.bridge.request(Methods.queryClose, { queryId });
  } catch (error) {
    // Not worth reporting: the result is evicted by the cache budget anyway.
    log.debug(`Releasing the DDL result '${queryId}' failed: ${describeError(error)}`);
  }
}

// ---------------------------------------------------------------------------
// history
// ---------------------------------------------------------------------------

async function insertHistory(node: HistoryNode | undefined): Promise<void> {
  if (!node) {
    // Reachable only if the menu contribution and the tree element disagree; say so rather than
    // returning in silence, which is how this command appeared to be broken rather than unhandled.
    log.debug('Insert-from-history was invoked without a history item');
    return;
  }
  const { sql } = node.entry;

  const editor = vscode.window.activeTextEditor;
  if (editor && isSqlDocument(editor.document)) {
    // Replace a selection when there is one: the user pointed at something, so appending next to it
    // would leave them with the old text still in the editor.
    await editor.edit((builder) => {
      if (editor.selection.isEmpty) {
        builder.insert(editor.selection.active, sql);
      } else {
        builder.replace(editor.selection, sql);
      }
    });
    return;
  }

  const document = await vscode.workspace.openTextDocument({
    language: 'sql',
    content: `${sql}\n`,
  });
  await vscode.window.showTextDocument(document);
}

async function deleteHistory(
  dependencies: CommandDependencies,
  node: HistoryNode | undefined,
): Promise<void> {
  if (node) {
    await dependencies.history.remove(node.entry.id);
  }
}

async function clearHistory(dependencies: CommandDependencies): Promise<void> {
  const confirmed = await vscode.window.showWarningMessage(
    t('Clear the whole query history?'),
    { modal: true },
    t('Clear'),
  );
  if (confirmed === t('Clear')) {
    await dependencies.history.clear();
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Finds the connection a document should run against, offering a picker when it has none. */
async function resolveProfile(
  dependencies: CommandDependencies,
  document: vscode.TextDocument,
): Promise<ConnectionProfile | undefined> {
  const bound = dependencies.binding.resolve(document);
  if (bound) {
    if (!dependencies.connections.isConnected(bound.id)) {
      await ensureConnected(dependencies, bound);
    }
    return bound;
  }

  const options = dependencies.store.list().map((profile) => ({
    label: profileLabel(profile),
    description: profile.url,
    profile,
  }));
  if (options.length === 0) {
    void vscode.window.showInformationMessage(t('Add a connection first.'));
    return undefined;
  }

  const picked = await vscode.window.showQuickPick(options, {
    title: t('This file is not attached to a connection'),
  });
  if (!picked) {
    return undefined;
  }

  // Remember the answer: having to choose again on every run would be tedious.
  await dependencies.binding.bind(document, picked.profile);
  await ensureConnected(dependencies, picked.profile);
  return picked.profile;
}

async function ensureConnected(
  dependencies: CommandDependencies,
  profile: ConnectionProfile,
): Promise<void> {
  if (dependencies.connections.isConnected(profile.id)) {
    return;
  }
  try {
    await dependencies.connections.connect(profile, { silent: true });
  } catch {
    // connect() already surfaced the reason; the run below will fail with the same detail.
    log.debug(`Proceeding without an established connection to '${profileLabel(profile)}'`);
  }
}

/**
 * Asks before running something that looks destructive.
 *
 * Only for statements that would affect an unbounded number of rows or drop objects. Prompting on
 * every write would train the user to click through, which is how the prompt stops protecting
 * anything.
 */
async function confirmIfDestructive(sql: string): Promise<boolean> {
  if (!vscode.workspace.getConfiguration().get<boolean>(Config.confirmDangerous, true)) {
    return true;
  }
  if (!isDestructive(sql)) {
    return true;
  }

  const summary = sql.replace(/\s+/g, ' ').trim().slice(0, 120);
  const confirmed = await vscode.window.showWarningMessage(
    t(
      'This statement affects an unbounded number of rows or drops an object:\n\n{0}',
      summary,
    ),
    { modal: true },
    t('Run Anyway'),
  );
  return confirmed === t('Run Anyway');
}

/**
 * The table's name as SQL has to write it.
 *
 * The catalog is included only when the driver reads inside catalogs. PostgreSQL and openGauss report
 * one but ignore it in their metadata reads, where `otherdb.public.users` names a table that does not
 * exist; MySQL and SQL Server do read inside it, and leaving it out names a same-named table in
 * whichever database the connection happens to point at. Same capabilities check as the tree's
 * catalog level, so the two cannot disagree about what a table is called.
 */
function tableSqlName(
  dependencies: CommandDependencies,
  connectionId: string,
  table: TableNode,
): string {
  const capabilities = dependencies.connections.capabilities(connectionId);
  const parts = [
    capabilities?.supportsCatalogs === true ? table.catalog : undefined,
    table.schema,
    table.table.name,
  ].filter((part): part is string => Boolean(part));
  return parts
    .map((part) => quoteIdentifier(capabilities?.identifierQuoteString, part))
    .join('.');
}

/**
 * Quotes an identifier with the character the database itself reported.
 *
 * There is no per-database quoting logic in the extension; the character comes from
 * `getIdentifierQuoteString()`, and a database that cannot quote is sent the bare name. This is what
 * lets generated SQL work against a database the project has never been taught about.
 */
function quoteIdentifier(quote: string | undefined, name: string): string {
  return quote ? quote + name.split(quote).join(quote + quote) + quote : name;
}
