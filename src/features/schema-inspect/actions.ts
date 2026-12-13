import * as vscode from 'vscode';

import { Config, connectionDirective } from '../../constants';
import { profileLabel, type ConnectionProfile } from '../../model/ConnectionProfile';
import type { TableDetail } from '../../model/tableDetails';
import type { DatabaseTreeNode } from '../metadata-tree/nodeTypes';
import {
  appliesTo,
  buildActionContext,
  expandAction,
  parseActions,
  unresolvedPlaceholders,
} from '../../sql/actionTemplate';
import { ensureConnected } from '../../service/QuerySession';
import { log } from '../../util/logger';
import { t } from '../../util/i18n';
import type { CommandDependencies } from '../../commands/types';

/**
 * Runs a statement for a schema action.
 *
 * Injected rather than imported: executing a statement is the query-execution feature's job, and an
 * action reaching into it would be the feature-to-feature dependency the split is meant to remove.
 * The composition layer wires the two together, which also keeps the destructive-statement prompt on
 * the one path every statement takes - an action is user-written SQL and can drop a table exactly
 * like something typed into an editor.
 */
export type StatementRunner = (
  dependencies: CommandDependencies,
  editor: vscode.TextEditor,
  profile: ConnectionProfile,
  sql: string,
) => Promise<unknown>;

/**
 * Runs a user-defined SQL action against the node it was invoked on.
 *
 * The statement is opened in a real, bound editor rather than executed invisibly. That costs one
 * document and buys three things: the user sees exactly what ran, can correct it and run it again,
 * and the result panel needs no second code path for a source that is not an editor.
 */
export async function runCustomAction(
  dependencies: CommandDependencies,
  node: DatabaseTreeNode | undefined,
  runStatement: StatementRunner,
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

  await runStatement(dependencies, editor, profile, sql);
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
