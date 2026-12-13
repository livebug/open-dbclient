import type * as vscode from 'vscode';

import type { ConnectionProfile } from '../../model/ConnectionProfile';
import type { CommandDependencies } from '../../commands/types';
import {
  ensureConnected,
  resolveDocumentProfile,
} from '../../service/QuerySession';

/**
 * Finds the connection a document should run against, opened if it was not.
 *
 * The two halves live in `service/QuerySession.ts` because exporting a result needs them too. This
 * module is where execution combines them: a statement cannot be sent before the session exists,
 * whereas opening an export dialog before connecting would prompt for a password for no reason.
 */
export async function resolveProfile(
  dependencies: CommandDependencies,
  document: vscode.TextDocument,
): Promise<ConnectionProfile | undefined> {
  const profile = await resolveDocumentProfile(dependencies, document);
  if (!profile) {
    return undefined;
  }
  await ensureConnected(dependencies, profile);
  return profile;
}
