/**
 * How a table's name has to be written in SQL.
 *
 * Kept out of the command modules because two features need it - running `SELECT * FROM table` and
 * exporting a table - and they must not spell the same table differently: one of them naming the
 * wrong catalog is a query against a different database, not a cosmetic difference.
 */

/** The driver capabilities that decide whether a catalog belongs in a name, and how to quote it. */
export interface IdentifierCapabilities {
  readonly supportsCatalogs: boolean;
  readonly identifierQuoteString?: string;
}

/**
 * The table's name as SQL has to write it.
 *
 * The catalog is included only when the driver reads inside catalogs. PostgreSQL and openGauss report
 * one but ignore it in their metadata reads, where `otherdb.public.users` names a table that does not
 * exist; MySQL and SQL Server do read inside it, and leaving it out names a same-named table in
 * whichever database the connection happens to point at. Same capabilities check as the tree's
 * catalog level, so the two cannot disagree about what a table is called.
 */
export function tableSqlName(
  table: {
    readonly catalog?: string;
    readonly schema?: string;
    readonly table: { readonly name: string };
  },
  capabilities: IdentifierCapabilities | undefined,
): string {
  const parts = [
    capabilities?.supportsCatalogs === true ? table.catalog : undefined,
    table.schema,
    table.table.name,
  ].filter((part): part is string => Boolean(part));
  return parts
    .map((part) => quoteIdentifier(capabilities?.identifierQuoteString, part))
    .join('.');
}

/**
 * Quotes an identifier with the character the database itself reported.
 *
 * There is no per-database quoting logic in the extension; the character comes from
 * `getIdentifierQuoteString()`, and a database that cannot quote is sent the bare name. This is what
 * lets generated SQL work against a database the project has never been taught about.
 */
export function quoteIdentifier(quote: string | undefined, name: string): string {
  return quote ? quote + name.split(quote).join(quote + quote) + quote : name;
}
