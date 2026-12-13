import * as vscode from 'vscode';

import { Config } from '../constants';

/**
 * The client-side parts of a `query.execute` request.
 *
 * Two features send statements outside the result-panel flow - the editor runner and the DDL fetch -
 * and they have to agree on both of these. One counter keeps the identifiers unique: two module-level
 * counters could mint the same id in the same millisecond, and cancelling or releasing one result
 * would then name the other. Reading the settings in one place keeps a result of `DESC` treated the
 * same as a result of the user's own statement.
 */

/** A client-side query identifier, unique within this session. */
let querySequence = 0;

/** Mints the next client-side query identifier. */
export function nextQueryId(): string {
  querySequence++;
  return `q${Date.now().toString(36)}-${querySequence}`;
}

/**
 * Whether the bridge should read column comments for a result it is about to return.
 *
 * Read at call time rather than cached, like every other setting the request reads: turning it off
 * should take effect on the next query, not the next window.
 */
export function columnRemarks(): boolean {
  return vscode.workspace.getConfiguration().get<boolean>(Config.resultColumnRemarks, true);
}
