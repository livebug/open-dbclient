import * as vscode from 'vscode';

import { Config } from '../../constants';
import { Methods } from '../../bridge/protocol';
import type { QueryExecuteResult } from '../../bridge/protocol';
import { profileLabel, type ConnectionProfile } from '../../model/ConnectionProfile';
import { qualifiedName, type DatabaseTreeNode, type TableNode } from '../metadata-tree/nodeTypes';
import { isSqlDocument } from '../../service/SqlEditorBinding';
import { ensureConnected } from '../../service/QuerySession';
import { columnRemarks, nextQueryId } from '../../service/QueryRequest';
import { ResultPanel } from '../result-writeback/ResultPanel';
import { resolveStatementToRun, splitStatements } from '../../util/sqlStatementParser';
import { tableSqlName } from '../../util/sqlNames';
import { describeError, log, summarizeSql } from '../../util/logger';
import { t } from '../../util/i18n';
import type { CommandDependencies } from '../../commands/types';
import { confirmIfDestructive } from './dangerous';
import { execute } from './execute';
import { resolveProfile } from './profile';

/** Runs the selection, or the statement under the cursor, or the whole script. */
export async function runFromEditor(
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
      if (!(await runConfirmedStatement(dependencies, editor, profile, statement.text))) {
        return;
      }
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
  await runConfirmedStatement(dependencies, editor, profile, sql);
}

/**
 * Runs one statement identified by an explicit range.
 *
 * Used by the code lens above each statement. The range is carried by the lens rather than derived
 * from the cursor, because between drawing the lens and clicking it the user may have moved the
 * cursor elsewhere, and running a statement other than the one clicked would be indefensible.
 */
export async function runSingleStatement(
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
  await runConfirmedStatement(dependencies, editor, profile, sql);
}

/**
 * Confirms a statement that looks destructive and, if allowed, runs it.
 *
 * Returns false when the user refused, so a caller running a script statement by statement stops
 * instead of silently skipping one and carrying on with the rest.
 *
 * Exported for the schema-action path, which has a statement of its own to run. The step includes
 * the confirmation because an action can be destructive too, and a second entry point into
 * `execute` that skipped the prompt would be the one that eventually drops a table.
 */
export async function runConfirmedStatement(
  dependencies: CommandDependencies,
  editor: vscode.TextEditor,
  profile: ConnectionProfile,
  rawSql: string,
): Promise<boolean> {
  if (!(await confirmIfDestructive(rawSql))) {
    return false;
  }
  await execute(dependencies, editor, profile, rawSql);
  return true;
}

/**
 * Runs a dialect-free "show me this table" query.
 *
 * The statement is plain `SELECT * FROM <table>` with a row ceiling applied at the protocol level via
 * `maxRows`. Every alternative - `LIMIT`, `TOP`, `ROWNUM` - would be a dialect, and the ceiling is
 * already expressible in standard JDBC, so none of them are needed.
 */
export async function runTablePreview(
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

  const sql = `SELECT * FROM ${tableSqlName(table, dependencies.connections.capabilities(profile.id))}`;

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

/** Cancels the statement the active editor started. */
export async function cancelCurrent(dependencies: CommandDependencies): Promise<void> {
  const editor = vscode.window.activeTextEditor;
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
