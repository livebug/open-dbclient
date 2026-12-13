import * as vscode from 'vscode';

import { connectionDirective } from '../../constants';
import { profileLabel, type ConnectionProfile } from '../../model/ConnectionProfile';
import type { DatabaseTreeNode } from '../metadata-tree/nodeTypes';
import { t } from '../../util/i18n';
import type { CommandDependencies } from '../../commands/types';

/**
 * `New Query`: creates a SQL file already attached to a connection.
 *
 * The profile picker lives here rather than in the shared session service because this is the one
 * caller that opens a file without a document to resolve first; it either has a node that names the
 * connection or it has to ask, and both messages are about creating a file rather than reading one.
 */
export async function openQuery(
  dependencies: CommandDependencies,
  node: DatabaseTreeNode | undefined,
): Promise<void> {
  let profile: ConnectionProfile | undefined;

  if (node?.kind === 'connection') {
    profile = node.profile;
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
