import * as vscode from 'vscode';

import { Config } from '../../constants';
import { qualifiedName, type DatabaseTreeNode, type TableNode } from '../metadata-tree/nodeTypes';
import { metadataQueryExamples, parseMetadataQueries } from '../../sql/metadataQueries';
import { describeError, log } from '../../util/logger';
import { t } from '../../util/i18n';
import type { CommandDependencies } from '../../commands/types';

/**
 * The schema commands: what an object contains, and the cache and configuration behind it.
 *
 * Refreshing and installing example metadata queries share this module with the column and index
 * views because all four act on the same schema listings. Splitting them would only move the shared
 * "which cache is stale" decisions further apart.
 */

/** Shows a table's columns as a read-only document. */
export async function showColumns(
  dependencies: CommandDependencies,
  node: DatabaseTreeNode | undefined,
): Promise<void> {
  if (node?.kind !== 'table' && node?.kind !== 'view') {
    return;
  }
  const table = node as TableNode;
  try {
    const columns = await dependencies.metadata.columns({
      connectionId: table.connectionId,
      catalog: table.catalog,
      schema: table.schema,
      table: table.table.name,
      connectionName: dependencies.connections.displayNameOf(table.connectionId),
      url: dependencies.connections.urlOf(table.connectionId),
    });

    const path = qualifiedName(table.catalog, table.schema, table.table.name);
    const lines = [
      t('-- Columns of {0}', path),
      '',
      `${'#'.padEnd(5)}${t('Name').padEnd(34)}${t('Type').padEnd(26)}${t('Null').padEnd(7)}${t('Key').padEnd(5)}${t('Default')}`,
      '-'.repeat(100),
    ];
    for (const column of columns) {
      lines.push(
        String(column.ordinal).padEnd(5) +
          column.name.padEnd(34) +
          column.displayType.padEnd(26) +
          (column.nullableKnown ? (column.nullable ? t('YES') : t('NO')) : '?').padEnd(7) +
          (column.primaryKey ? 'PK' : '').padEnd(5) +
          (column.defaultValue ?? ''),
      );
      if (column.remarks) {
        lines.push(`${' '.repeat(5)}-- ${column.remarks}`);
      }
    }
    if (columns.length === 0) {
      lines.push(t('-- The driver reported no columns.'));
    }

    await dependencies.virtualDocuments.show(`${path}.columns`, 'sql', lines.join('\n'));
  } catch (error) {
    void vscode.window.showErrorMessage(t('Could not read columns: {0}', describeError(error)));
  }
}

/** Shows a table's indexes, one line per index with its columns in order. */
export async function showIndexes(
  dependencies: CommandDependencies,
  node: DatabaseTreeNode | undefined,
): Promise<void> {
  if (node?.kind !== 'table') {
    return;
  }
  const table = node as TableNode;
  try {
    const indexes = await dependencies.metadata.indexes({
      connectionId: table.connectionId,
      catalog: table.catalog,
      schema: table.schema,
      table: table.table.name,
      connectionName: dependencies.connections.displayNameOf(table.connectionId),
      url: dependencies.connections.urlOf(table.connectionId),
    });

    const grouped = new Map<string, typeof indexes>();
    for (const index of indexes) {
      const key = index.name || t('(unnamed)');
      grouped.set(key, [...(grouped.get(key) ?? []), index]);
    }

    const path = qualifiedName(table.catalog, table.schema, table.table.name);
    const lines = [t('-- Indexes of {0}', path), ''];
    for (const [name, members] of grouped) {
      const sorted = [...members].sort((a, b) => a.ordinal - b.ordinal);
      const columns = sorted.map((member) => member.columnName ?? '?').join(', ');
      lines.push(`${sorted[0].unique ? 'UNIQUE ' : ''}${name} (${columns})  [${sorted[0].typeName}]`);
    }
    if (indexes.length === 0) {
      lines.push(t('-- The driver reported no indexes.'));
    }

    await dependencies.virtualDocuments.show(`${path}.indexes`, 'sql', lines.join('\n'));
  } catch (error) {
    void vscode.window.showErrorMessage(t('Could not read indexes: {0}', describeError(error)));
  }
}

/**
 * Drops every cached schema listing and repaints.
 *
 * Two commands, one behaviour: `refreshAll` is the button in the connections view's title bar and
 * `refreshMetadataCache` is the palette command. Registered from one function because the two are one job -
 * the manifest having offered two entry points is not a reason for them to drift apart, and a contributed
 * command with no handler at all is a button that answers "command not found".
 *
 * Both caches describe the same schema and go stale for the same reasons, so refreshing one without the
 * other would leave completion offering tables that no longer exist. Nothing here reconnects: this is for a
 * schema that changed underneath a connection that is still fine.
 */
export function refreshSchemaCache(dependencies: CommandDependencies): void {
  dependencies.metadataCache.invalidate();
  dependencies.tree.refresh();
  void vscode.window.showInformationMessage(t('Schema information refreshed.'));
}

/**
 * Writes the example metadata queries into the user's settings.
 *
 * Offered rather than made the default: replacing the source of every tree on every PostgreSQL-compatible
 * connection is a large change to make on somebody's behalf, and the rules are dialect SQL that the user
 * should be able to read before it applies to them.
 */
export async function installMetadataQueries(): Promise<void> {
  const configuration = vscode.workspace.getConfiguration();
  const existing = configuration.get<unknown>(Config.metadataQueries);
  const current = Array.isArray(existing) ? existing : [];
  const { queries } = parseMetadataQueries(current);

  const examples = metadataQueryExamples().filter(
    (example) => !queries.some((rule) => rule.id === example.id),
  );
  if (examples.length === 0) {
    void vscode.window.showInformationMessage(
      t('The example metadata queries are already configured.'),
    );
    return;
  }

  const confirmed = await vscode.window.showInformationMessage(
    t(
      "Add {0} example metadata query rule(s) to your user settings? They answer the tree's schema and table reads for PostgreSQL-compatible connections with information_schema instead of the driver, which is usually much faster.",
      examples.length,
    ),
    { modal: true },
    t('Add'),
  );
  if (confirmed !== t('Add')) {
    return;
  }

  // User settings rather than workspace: what a driver does is a property of the driver, not of the folder
  // that happens to be open.
  await configuration.update(
    Config.metadataQueries,
    [...current, ...examples],
    vscode.ConfigurationTarget.Global,
  );
  log.info(t('Added {0} example metadata query rule(s) to the user settings', examples.length));

  const open = await vscode.window.showInformationMessage(
    t('Added {0} example metadata query rule(s).', examples.length),
    t('Open Settings'),
  );
  if (open === t('Open Settings')) {
    await vscode.commands.executeCommand('workbench.action.openSettings', Config.metadataQueries);
  }
}
