import * as vscode from 'vscode';

import { Config } from '../../constants';
import { isDestructive } from '../../util/sqlStatementParser';
import { t } from '../../util/i18n';

/**
 * Asks before running something that looks destructive.
 *
 * Only for statements that would affect an unbounded number of rows or drop objects. Prompting on
 * every write would train the user to click through, which is how the prompt stops protecting
 * anything.
 *
 * Lives in the execution feature because only a statement that is about to run needs the question;
 * a schema read or an export never does.
 */
export async function confirmIfDestructive(sql: string): Promise<boolean> {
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
