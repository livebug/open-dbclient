/**
 * Which dialect a SQL script should be analysed as.
 *
 * The extension deliberately has no database-type field in a connection profile - it branches on what
 * the driver reports, never on a brand - so the dialect is derived in exactly two places:
 *
 * 1. the driver's `databaseProductName`, mapped onto one of the dialects the analyzer was built with;
 * 2. a `-- @dialect` directive in the script itself, which wins, because a file carried between
 *    environments knows more than the connection it happens to be opened against.
 *
 * The third answer is *no answer*: an unknown product, an unknown directive or no directive at all
 * returns `undefined`, and callers switch diagnostics off rather than guessing. Guessing produces the
 * one failure mode this project refuses - a red squiggle on SQL that is correct.
 *
 * Kept free of `vscode` so the unit tests can import it directly (see `protocol.ts`).
 */

/** The dialects `sql-analyzer --mode serve` is expected to be built with. */
export const ANALYZER_DIALECTS = ['hive', 'stasql', 'pgsql'] as const;

export type AnalyzerDialect = (typeof ANALYZER_DIALECTS)[number];

/**
 * `databaseProductName` fragments, grouped by the dialect that can parse them.
 *
 * Matching is a lowercase substring test because drivers are inconsistent about the exact string:
 * PostgreSQL reports `PostgreSQL`, openGauss-derived drivers report `openGauss`, and Transwarp's
 * report either `Transwarp Inceptor` or `StaSQL`. The list is data, not logic - adding a database is a
 * new line here, not a new branch anywhere else.
 */
const PRODUCT_DIALECTS: readonly { readonly dialect: AnalyzerDialect; readonly products: readonly string[] }[] = [
  { dialect: 'hive', products: ['hive', 'spark sql', 'sparksql'] },
  { dialect: 'stasql', products: ['stasql', 'transwarp', 'inceptor', 'argodb'] },
  { dialect: 'pgsql', products: ['postgres', 'opengauss', 'gaussdb', 'greenplum', 'redshift'] },
];

/**
 * The dialect directive, in the two spellings people write.
 *
 * Hand-written files say `-- @dialect: stasql`; the extension writes the colon-less form. Reading
 * only one of them would make the other look like no directive at all, which is the same mistake
 * `CONNECTION_DIRECTIVE` already learned to avoid.
 */
const DIALECT_DIRECTIVE = /^[ \t]*--[ \t]*@dialect(?:[ \t]*:[ \t]*|[ \t]+)(\S.*?)[ \t]*$/m;

/** True when a string is one of the dialects the analyzer is built with. */
export function isAnalyzerDialect(value: string | undefined): value is AnalyzerDialect {
  return value !== undefined && (ANALYZER_DIALECTS as readonly string[]).includes(value);
}

/**
 * Maps a driver's `databaseProductName` onto an analyzer dialect.
 *
 * Returns `undefined` for a product this build cannot analyse. Callers must treat that as "diagnostics
 * off", not as "retry with a default": analysing Oracle SQL as PostgreSQL would report syntax the
 * user never wrote.
 */
export function dialectForProduct(productName: string | undefined): AnalyzerDialect | undefined {
  if (!productName) {
    return undefined;
  }
  const normalised = productName.trim().toLowerCase();
  if (normalised.length === 0) {
    return undefined;
  }
  for (const entry of PRODUCT_DIALECTS) {
    if (entry.products.some((product) => normalised.includes(product))) {
      return entry.dialect;
    }
  }
  return undefined;
}

/**
 * Reads the `-- @dialect` directive from a script.
 *
 * An unrecognised name returns `undefined` rather than the raw text: a typo in a directive should turn
 * diagnostics off, exactly as if none had been written, instead of being forwarded to a server that
 * would reject it on every keystroke.
 */
export function parseDialectDirective(sql: string | undefined): AnalyzerDialect | undefined {
  if (!sql) {
    return undefined;
  }
  const match = DIALECT_DIRECTIVE.exec(sql);
  if (!match) {
    return undefined;
  }
  const name = match[1].trim().toLowerCase();
  return isAnalyzerDialect(name) ? name : undefined;
}

/**
 * The dialect to analyse a script with: the directive wins, the connection's product is the fallback.
 *
 * This is the only function callers need; the two inputs are kept separate above so each rule stays
 * testable on its own.
 */
export function dialectForScript(
  sql: string | undefined,
  productName?: string | undefined,
): AnalyzerDialect | undefined {
  return parseDialectDirective(sql) ?? dialectForProduct(productName);
}
