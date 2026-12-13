import * as vscode from 'vscode';

import { Config } from '../../constants';
import { Methods } from '../../bridge/protocol';
import type { QueryExecuteResult } from '../../bridge/protocol';
import { profileLabel, type ConnectionProfile } from '../../model/ConnectionProfile';
import { qualifiedName, type DatabaseTreeNode, type TableNode } from '../metadata-tree/nodeTypes';
import {
  buildActionContext,
  expandAction,
  matchDdlQuery,
  parseDdlQueries,
  unresolvedPlaceholders,
} from '../../sql/actionTemplate';
import { ResultPanel } from '../result-writeback/ResultPanel';
import { ensureConnected } from '../../service/QuerySession';
import { columnRemarks, nextQueryId } from '../../service/QueryRequest';
import { describeError, log, summarizeSql } from '../../util/logger';
import { t } from '../../util/i18n';
import type { CommandDependencies } from '../../commands/types';

/**
 * The DDL command, including the user-configured queries that can answer it.
 *
 * Kept apart from the column and index views because a DDL answer may be the result of a statement
 * the user wrote, which brings its own placeholder expansion, result routing and release of a result
 * nobody will page through.
 */

/**
 * Shows the DDL for a table.
 *
 * A user-written query takes precedence over the built-in generator whenever one matches the
 * connection. The generator reconstructs a `CREATE TABLE` from JDBC metadata, which cannot see storage
 * clauses or types the driver reports as `OTHER`; a database that can describe its own tables does it
 * better, and for several databases that is the only way to get a usable answer at all.
 */
export async function showDdl(
  dependencies: CommandDependencies,
  node: DatabaseTreeNode | undefined,
): Promise<void> {
  if (node?.kind !== 'table' && node?.kind !== 'view') {
    return;
  }
  const table = node as TableNode;
  const path = qualifiedName(table.catalog, table.schema, table.table.name);

  try {
    const profile = dependencies.store.find(table.connectionId);
    const rule = profile ? matchDdlQuery(profile.url, ddlQueryRules()) : undefined;
    if (profile && rule) {
      await showDdlFromQuery(dependencies, table, profile, path, rule);
      return;
    }

    const ddl = await dependencies.metadata.ddl({
      connectionId: table.connectionId,
      catalog: table.catalog,
      schema: table.schema,
      table: table.table.name,
    });
    await dependencies.virtualDocuments.show(`${path}`, 'sql', ddl);
  } catch (error) {
    void vscode.window.showErrorMessage(t('Could not generate DDL: {0}', describeError(error)));
  }
}

/** The configured DDL queries, with anything unusable reported once. */
function ddlQueryRules(): ReturnType<typeof parseDdlQueries>['queries'] {
  const parsed = parseDdlQueries(
    vscode.workspace.getConfiguration().get<unknown>(Config.ddlQueries),
  );
  for (const problem of parsed.problems) {
    log.warn(t('DDL query definition ignored: {0}', problem));
  }
  return parsed.queries;
}

/**
 * Runs a user-written DDL query and shows whatever came back.
 *
 * The result is shown as the database returned it rather than reinterpreted, because there is no
 * useful generalisation: `DESC` answers with rows and columns, and a function like
 * `pg_get_tabledef` answers with one long string. A single cell is opened as text, since a
 * multi-kilobyte `CREATE TABLE` inside a grid cell has to be double-clicked before it can be read.
 */
async function showDdlFromQuery(
  dependencies: CommandDependencies,
  table: TableNode,
  profile: ConnectionProfile,
  path: string,
  rule: { id: string; sql: string },
): Promise<void> {
  await ensureConnected(dependencies, profile);

  const quote = dependencies.connections.capabilities(profile.id)?.identifierQuoteString;
  const context = buildActionContext({
    catalog: table.catalog,
    schema: table.schema,
    table: table.table.name,
    remark: table.table.remarks,
    details: table.table.details,
    connectionName: profileLabel(profile),
    quote,
    // Same rule as a custom action: the catalog belongs in the name only when the driver reads inside
    // catalogs, so a MySQL `SHOW CREATE TABLE` names the table the tree is showing.
    includeCatalog: dependencies.connections.capabilities(profile.id)?.supportsCatalogs === true,
  });

  const unresolved = unresolvedPlaceholders(rule.sql, context);
  if (unresolved.length > 0) {
    void vscode.window.showWarningMessage(
      t(
        "The DDL query '{0}' uses {1}, which is not available for this table.",
        rule.id,
        unresolved.join(', '),
      ),
    );
    return;
  }

  const sql = expandAction(rule.sql, context);
  const queryId = nextQueryId();
  log.info(
    t(
      "Reading the DDL of '{0}' on '{1}' with {2}: {3}",
      path,
      profileLabel(profile),
      rule.id,
      summarizeSql(sql),
    ),
  );

  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: t('Reading the DDL of {0}', path) },
    () =>
      dependencies.bridge.request<QueryExecuteResult>(
        Methods.queryExecute,
        {
          connectionId: profile.id,
          sql,
          queryId,
          // These statements describe a table, so their result is small by construction; a ceiling
          // would only be a way to truncate the answer.
          maxRows: 0,
          pageSize: vscode.workspace.getConfiguration().get<number>(Config.fetchSize, 200),
          fetchSize: vscode.workspace.getConfiguration().get<number>(Config.fetchSize, 200),
          // The result of `DESC` or a privilege check is a grid a user reads, so it gets the same
          // treatment as any other result rather than being a special case to remember.
          columnRemarks: columnRemarks(),
        },
        { timeoutMs: 0 },
      ),
  );

  const single =
    result.hasResultSet && result.totalRows === 1 && (result.columns ?? []).length === 1
      ? result.rows?.[0]?.[0]
      : undefined;

  if (typeof single === 'string' && single.trim() !== '') {
    // The statement is shown alongside the result, so a surprising answer can be traced back to the
    // query that produced it without guessing which rule matched.
    await dependencies.virtualDocuments.show(
      `${path}`,
      'sql',
      `-- ${rule.id}: ${sql}\n\n${single}`,
    );
    await releaseResult(dependencies, result.queryId ?? queryId);
    return;
  }

  const panel = await ResultPanel.show({
    key: `${profile.id}:ddl:${path}`,
    title: t('DDL - {0}', table.table.name),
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
      await showDdl(dependencies, table);
    },
  });
  panel.setRunning(sql, profileLabel(profile));
  panel.setResult(result, sql, profileLabel(profile));
}

/** Frees a cached result that nobody is going to page through. */
async function releaseResult(dependencies: CommandDependencies, queryId: string): Promise<void> {
  try {
    await dependencies.bridge.request(Methods.queryClose, { queryId });
  } catch (error) {
    // Not worth reporting: the result is evicted by the cache budget anyway.
    log.debug(`Releasing the DDL result '${queryId}' failed: ${describeError(error)}`);
  }
}
