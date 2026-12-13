import * as vscode from 'vscode';

import { isSqlDocument } from '../../service/SqlEditorBinding';
import { log } from '../../util/logger';
import { t } from '../../util/i18n';
import type { CommandDependencies } from '../../commands/types';

/**
 * The shape of one query-history item.
 *
 * Declared structurally rather than imported from `features/history`: the split keeps features from
 * depending on each other, and all these commands need from a row is the statement text and the id
 * to delete it by. A `HistoryNode` from the history tree satisfies this without knowing about it.
 */
export interface HistoryEntryNode {
  readonly entry: {
    readonly id: string;
    readonly sql: string;
  };
}

/** Inserts a remembered statement into the active SQL editor, or into a new file. */
export async function insertHistory(node: HistoryEntryNode | undefined): Promise<void> {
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

/** Removes one entry from the history. */
export async function deleteHistory(
  dependencies: CommandDependencies,
  node: HistoryEntryNode | undefined,
): Promise<void> {
  if (node) {
    await dependencies.history.remove(node.entry.id);
  }
}

/** Empties the history, after a modal confirmation. */
export async function clearHistory(dependencies: CommandDependencies): Promise<void> {
  const confirmed = await vscode.window.showWarningMessage(
    t('Clear the whole query history?'),
    { modal: true },
    t('Clear'),
  );
  if (confirmed === t('Clear')) {
    await dependencies.history.clear();
  }
}
