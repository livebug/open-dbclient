import * as vscode from 'vscode';

import { Config } from '../../constants';
import { Methods } from '../../bridge/protocol';
import type { QueryExecuteResult } from '../../bridge/protocol';
import { profileLabel, type ConnectionProfile } from '../../model/ConnectionProfile';
import { ResultPanel } from '../result-writeback/ResultPanel';
import { VariablesView } from '../variables/VariablesView';
import { columnRemarks, nextQueryId } from '../../service/QueryRequest';
import { describeError, log, summarizeSql } from '../../util/logger';
import { t } from '../../util/i18n';
import type { CommandDependencies } from '../../commands/types';

/**
 * Runs a statement and routes the outcome into the result panel.
 *
 * The only place a user's statement is sent, so the variable resolution, history recording and
 * schema-cache invalidation below cannot disagree between the keybinding, the code lens and
 * "Run again".
 */
export async function execute(
  dependencies: CommandDependencies,
  editor: vscode.TextEditor,
  profile: ConnectionProfile,
  rawSql: string,
): Promise<void> {
  // Parameters are resolved here rather than at each call site, so the code lens, the keybinding and
  // "Run again" all behave the same way. Re-running therefore picks up edits to the values.
  const resolved = dependencies.variables.resolve(rawSql);
  if (resolved.missing.length > 0) {
    // Placeholders without a value are left in the statement rather than blanked out, and the run is
    // refused: sending `> ` to a database would either fail confusingly or query something else.
    void VariablesView.reveal();
    void vscode.window.showWarningMessage(
      t(
        'Fill in {0} before running this statement.',
        resolved.missing.map((name) => `\${${name}}`).join(', '),
      ),
    );
    return;
  }
  const sql = resolved.sql;

  const panel = await ResultPanel.show({
    key: `${profile.id}:${editor.document.uri.toString()}`,
    title: t('Result - {0}', profileLabel(profile)),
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
      // Re-resolved from the raw statement so an edited variable value is picked up by "Run again".
      await execute(dependencies, editor, profile, rawSql);
    },
  });
  const queryId = nextQueryId();
  panel.setRunning(sql, profileLabel(profile), queryId);

  // Logged before the request rather than after the result, because the useful moment is while the
  // statement is still running: that is when the question "what is it doing?" gets asked. The raw
  // statement is logged so a token that arrived through a variable never reaches the output channel.
  log.info(`Running on '${profileLabel(profile)}': ${summarizeSql(rawSql)}`);

  const startedAt = Date.now();
  try {
    const result = await dependencies.bridge.request<QueryExecuteResult>(
      Methods.queryExecute,
      {
        connectionId: profile.id,
        sql,
        // Supplied by the caller so that cancellation has something to name while the statement is
        // still executing. The bridge only generates an identifier when none is provided.
        queryId,
        // How much of a result is materialised. Exports deliberately ignore this and stream the whole
        // table, so the ceiling only bounds what the grid holds.
        maxRows: vscode.workspace.getConfiguration().get<number>(Config.maxRows, 100_000),
        pageSize: vscode.workspace.getConfiguration().get<number>(Config.fetchSize, 200),
        fetchSize: vscode.workspace.getConfiguration().get<number>(Config.fetchSize, 200),
        // A column's comment is a metadata round trip per table in the result, and on the slow drivers this
        // project is aimed at that call is the expensive part. The panel shows them, so it asks; the reads
        // behind the tree do not, and neither does anything else that never displays a header.
        columnRemarks: columnRemarks(),
      },
      // A query has no deadline: it is the user's to cancel, and imposing a timeout would abort
      // legitimate long-running work with no way to opt out.
      { timeoutMs: 0 },
    );

    dependencies.history.record({
      // The statement as the user wrote it, with `${NAME}` intact: history is written to disk, and the
      // resolved SQL can contain a token or a password that must not be persisted in clear text.
      sql: rawSql,
      connectionId: profile.id,
      connectionName: profileLabel(profile),
      elapsedMillis: result.elapsedMillis,
      succeeded: true,
      rowCount: result.hasResultSet ? result.totalRows : result.updateCount,
    });

    if (result.hasResultSet) {
      panel.setResult(result, sql, profileLabel(profile));
    } else {
      panel.setUpdate(result.updateCount ?? 0, result.elapsedMillis, sql, profileLabel(profile));
    }

    log.info(
      t(
        "Finished in {0} ms on '{1}': {2}",
        result.elapsedMillis,
        profileLabel(profile),
        result.hasResultSet
          ? t('{0} row(s)', (result.totalRows ?? 0).toLocaleString())
          : t('{0} row(s) affected', result.updateCount ?? 0),
      ),
    );

    // A statement that changed the schema invalidates what the tree is showing, and the completion
    // cache too: without that, a table created by this statement is not suggested until the cache is
    // refreshed by hand.
    if (/\b(create|drop|alter|rename)\b/i.test(sql)) {
      dependencies.tree.invalidateTableListings(profile.id);
      dependencies.metadataCache.invalidate(profile.id);
    }
  } catch (error) {
    dependencies.history.record({
      sql: rawSql,
      connectionId: profile.id,
      connectionName: profileLabel(profile),
      elapsedMillis: Date.now() - startedAt,
      succeeded: false,
      errorMessage: describeError(error),
    });
    panel.setError(error, sql, profileLabel(profile));
  }
}
