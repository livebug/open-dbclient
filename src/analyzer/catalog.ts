import type { CatalogColumn, CatalogTable, RequiredTable } from './protocol.ts';

/**
 * Pure helpers for the two-phase catalog exchange with the SQL analyzer.
 *
 * The analyzer never connects to a database. When it reports that a script needs a physical table,
 * the extension reads the table's columns through the normal metadata service, pushes them with
 * `catalog.upsert`, and asks the analyzer to analyze again. These helpers keep that bookkeeping out
 * of the extension host so it can be tested without VS Code.
 */

/** Stable key for a required table, used to remember which columns were already pushed. */
export function requiredTableKey(table: RequiredTable): string {
  return [table.catalog ?? '', table.schema ?? '', table.table.toLowerCase()].join('\u0000');
}

/** A qualified name the metadata reader accepts: schema.table or catalog.schema.table. */
export function qualifiedRequiredTable(table: RequiredTable): string {
  return [table.catalog, table.schema, table.table]
    .filter((part): part is string => Boolean(part))
    .join('.');
}

/** Required tables whose columns have not been pushed to the analyzer yet. */
export function missingRequiredTables(
  requires: readonly RequiredTable[],
  pushed: ReadonlySet<string>,
): RequiredTable[] {
  return requires.filter((table) => !pushed.has(requiredTableKey(table)));
}

/** One catalog.upsert entry built from a required table and the columns read for it. */
export function catalogTableOf(
  table: RequiredTable,
  columns: readonly {
    readonly name: string;
    readonly displayType?: string;
    readonly remarks?: string;
    readonly primaryKey?: boolean;
  }[],
): CatalogTable {
  return {
    catalog: table.catalog,
    schema: table.schema,
    table: table.table,
    columns: columns.map((column): CatalogColumn => ({
      name: column.name,
      type: column.displayType,
      comment: column.remarks,
      primaryKey: column.primaryKey,
    })),
  };
}
