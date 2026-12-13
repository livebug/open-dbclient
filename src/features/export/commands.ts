import * as vscode from 'vscode';

import type { DatabaseTreeNode, TableNode } from '../metadata-tree/nodeTypes';
import { isSqlDocument } from '../../service/SqlEditorBinding';
import { ensureConnected, resolveDocumentProfile } from '../../service/QuerySession';
import { resolveStatementToRun } from '../../util/sqlStatementParser';
import { tableSqlName } from '../../util/sqlNames';
import { VariablesView } from '../variables/VariablesView';
import { t } from '../../util/i18n';
import type { CommandDependencies } from '../../commands/types';

/**
 * The export commands: the statement in the editor, and a whole table from the tree.
 *
 * Both end in `exportService.exportResult`, so they share a module: the difference between them is
 * where the SQL comes from, not how the file is written.
 */

/** Exports the statement under the cursor (or the selection) from the active SQL editor. */
export async function exportFromEditor(dependencies: CommandDependencies): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !isSqlDocument(editor.document)) {
    void vscode.window.showInformationMessage(t('Open a SQL file to export a query.'));
    return;
  }

  const profile = await resolveDocumentProfile(dependencies, editor.document);
  if (!profile) {
    return;
  }
  // Opened before the statement is looked up, matching the order the run path uses: a missing
  // connection is reported before anything else is decided.
  await ensureConnected(dependencies, profile);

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

/** Exports a table (or view) from the tree as the rows a `SELECT *` returns. */
export async function exportTable(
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
  const qualified = tableSqlName(table, dependencies.connections.capabilities(profile.id));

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
