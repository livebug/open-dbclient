import * as vscode from 'vscode';

import { Commands } from '../constants';
import type { DatabaseTreeNode } from '../features/metadata-tree/nodeTypes';
import type { HistoryEntryNode } from '../features/query-execution/history';
import {
  cancelCurrent,
  runConfirmedStatement,
  runFromEditor,
  runSingleStatement,
  runTablePreview,
} from '../features/query-execution/run';
import { openQuery } from '../features/query-execution/openQuery';
import { clearHistory, deleteHistory, insertHistory } from '../features/query-execution/history';
import { exportFromEditor, exportTable } from '../features/export/commands';
import {
  installMetadataQueries,
  refreshSchemaCache,
  showColumns,
  showIndexes,
} from '../features/schema-inspect/commands';
import { showDdl } from '../features/schema-inspect/ddl';
import { runCustomAction } from '../features/schema-inspect/actions';
import type { CommandDependencies } from './types';

/**
 * Commands that run statements and inspect schema.
 *
 * This module is the composition layer only: it owns the command ids, narrows the arguments VS Code
 * passes to handlers, and wires the features together. Every implementation lives in
 * `features/query-execution`, `features/schema-inspect` or `features/export`, which do not import
 * each other - the one collaboration between them (an action runs a statement) is wired below.
 */
export function registerQueryCommands(dependencies: CommandDependencies): vscode.Disposable[] {
  const register = (command: string, handler: (...args: unknown[]) => unknown): vscode.Disposable =>
    vscode.commands.registerCommand(command, handler);

  return [
    register(Commands.openQuery, (node) => openQuery(dependencies, asNode(node))),
    register(Commands.runQuery, () => runFromEditor(dependencies, false)),
    register(Commands.runStatement, (range) =>
      runSingleStatement(dependencies, range as vscode.Range | undefined),
    ),
    register(Commands.runAllQueries, () => runFromEditor(dependencies, true)),
    register(Commands.runQueryFromTree, (node) => runTablePreview(dependencies, asNode(node))),
    register(Commands.runCustomAction, (node) =>
      runCustomAction(dependencies, asNode(node), runConfirmedStatement),
    ),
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

/** The untyped argument a tree command receives, narrowed to the nodes these commands understand. */
function asNode(value: unknown): DatabaseTreeNode | undefined {
  return typeof value === 'object' && value !== null && 'kind' in value
    ? (value as DatabaseTreeNode)
    : undefined;
}

/**
 * Narrowing for query-history items.
 *
 * These are a different shape from tree nodes and carry no `kind`, so reusing `asNode` for them
 * silently produced `undefined` and the commands returned without doing anything at all.
 */
function asHistoryNode(value: unknown): HistoryEntryNode | undefined {
  return typeof value === 'object' && value !== null && 'entry' in value
    ? (value as HistoryEntryNode)
    : undefined;
}
