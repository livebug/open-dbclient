/**
 * Comment text derived from database remarks for SQL completion.
 *
 * Two different renderings are needed and they are deliberately separate:
 *
 * - the suggestion list shows a one-line, length-limited description next to the column name;
 * - accepting the suggestion may append a SQL block comment, which must be a single line (a remark
 *   containing a newline would otherwise break the statement) and must not be able to close itself
 *   early (an embedded comment terminator inside the text).
 */

/** Command executed by VS Code after a completion carrying a comment is accepted. */
export const INSERT_COMPLETION_COMMENT = 'open-dbclient.insertCompletionComment';

/** Longest block comment appended to a statement when the feature is on. */
export const MAX_COMMENT_LENGTH = 200;

/** Flattens a remark into one line, escaping anything that would end the comment early. */
export function formatCompletionComment(remark: string | undefined): string | undefined {
  if (remark === undefined) {
    return undefined;
  }
  const flattened = remark.replace(/\s+/g, ' ').trim();
  if (flattened === '') {
    return undefined;
  }
  const safe = flattened.replace(/\*\//g, '* /');
  const clipped =
    safe.length > MAX_COMMENT_LENGTH ? `${safe.slice(0, MAX_COMMENT_LENGTH - 1)}…` : safe;
  return `/* ${clipped} */`;
}

/**
 * The one-line description shown in the suggestion list.
 *
 * Kept short on purpose: the list is narrow, and the full remark is already in the item's
 * documentation pane, which is where someone who needs the whole text looks.
 */
export function inlineComment(remark: string | undefined, limit = 40): string | undefined {
  const flattened = remark?.replace(/\s+/g, ' ').trim();
  if (!flattened) {
    return undefined;
  }
  return flattened.length > limit ? `${flattened.slice(0, limit - 1)}…` : flattened;
}
