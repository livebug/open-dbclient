import * as vscode from 'vscode';

import { profileLabel, type ConnectionProfile } from '../model/ConnectionProfile';
import type { ConnectionStore } from '../model/ConnectionStore';
import type { ConnectionService } from './ConnectionService';
import type { SqlEditorBinding } from './SqlEditorBinding';
import { t } from '../util/i18n';
import { log } from '../util/logger';

/**
 * The services that answer "which saved connection does this document belong to".
 *
 * In the service layer rather than in `features/query-execution` because exporting a result and
 * reading a table's DDL ask the same question without being part of running a statement. The
 * alternative - each feature resolving the binding itself - would put the picker, the
 * write-back-into-the-file decision and the connection guarantee in three places that could drift.
 *
 * Typed narrowly on purpose: these functions take the two services they use rather than the whole
 * command dependency bag, so a caller cannot quietly start reading settings or a tree from here.
 */
export interface QuerySessionDependencies {
  readonly store: ConnectionStore;
  readonly connections: ConnectionService;
  readonly binding: SqlEditorBinding;
}

/**
 * Finds the connection a document should run against, offering a picker when it has none.
 *
 * Does not connect: opening a connection is only wanted when something is about to be read, and a
 * file can be resolved while the user is still deciding what to run. The caller that is about to
 * send a statement follows this with {@link ensureConnected}.
 */
export async function resolveDocumentProfile(
  dependencies: QuerySessionDependencies,
  document: vscode.TextDocument,
): Promise<ConnectionProfile | undefined> {
  const bound = dependencies.binding.resolve(document);
  if (bound) {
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
  return picked.profile;
}

/**
 * Opens the profile if it is not open already.
 *
 * A failure is logged and swallowed because `connect()` has already reported it: the statement the
 * caller is about to send will fail with the same detail, so failing here would produce two dialogs
 * for one problem. The run then fails against the bridge, which is where the error belongs.
 */
export async function ensureConnected(
  dependencies: QuerySessionDependencies,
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
