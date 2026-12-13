/**
 * Row identity, expressed the way a result's columns are.
 *
 * A commit statement has to name the columns that identify a row, and those columns are decided once
 * per table (the primary key, or the user's answer) while the same table can be selected in any column
 * order. Remembering the indexes instead of the names made the second statement target whatever
 * happened to be in those positions: `SELECT * FROM users` followed by `SELECT name, id FROM users`
 * reused index 0 and built `WHERE name = ...`, which updates every row called by that name.
 *
 * Kept free of `vscode` so the rule can be tested directly, like the other modules under `src/sql`.
 */

/** One result column, of which only the name matters here. */
export interface NamedColumn {
  readonly name: string;
}

/**
 * The positions of the cached columns in the result, or undefined when one of them is missing.
 *
 * Names are compared case-insensitively because drivers disagree about the case they report, and a
 * table's key read and its result set are two different calls. Undefined rather than a partial answer:
 * an identity covering only some of the columns identifies nothing, so the caller must read the key
 * again or ask, never fall back to the indexes it remembered.
 */
export function remapIdentity(
  cachedNames: readonly string[],
  columns: readonly NamedColumn[],
): readonly number[] | undefined {
  const positions = new Map<string, number>();
  columns.forEach((column, index) => {
    const key = column.name.toLowerCase();
    // First occurrence wins: a result that repeats a name cannot be identified unambiguously by it,
    // and taking the first is at least stable.
    if (!positions.has(key)) {
      positions.set(key, index);
    }
  });

  const indexes: number[] = [];
  for (const name of cachedNames) {
    const index = positions.get(name.toLowerCase());
    if (index === undefined) {
      return undefined;
    }
    indexes.push(index);
  }
  return indexes;
}
