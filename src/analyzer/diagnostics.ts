/**
 * The rules behind the SQL diagnostics in the Problems panel.
 *
 * Everything here is pure: no `vscode`, no `node:` imports, so the unit tests load it under plain Node
 * (see `protocol.ts` for the same reasoning). The extension host adapter - the diagnostic collection,
 * the document listeners and the debounce - lives in `diagnosticsController.ts`, because importing
 * `vscode` at module scope here would make these rules untestable.
 *
 * Two decisions are worth stating, because they are what keeps the red dots honest:
 *
 * - **Positions are never converted.** The analyzer reports 0-based UTF-16 positions against the text
 *   this client sent, which is exactly what `vscode.Position` is. The only adjustment made is
 *   clamping, for a server that reports a position past the end of a document that changed underneath
 *   it - a squiggle at the last character is better than one at a position VS Code refuses.
 * - **An empty answer is a valid answer.** No diagnostics clears the file. The caller must not
 *   interpret "nothing was reported" as "the check did not run"; that is what the skip reasons and the
 *   controller's clearing behaviour are for.
 */

import type { Diagnostic, Position } from './protocol.ts';

/** Severities as VS Code names them; the analyzer's `info` is the one that differs. */
export type MappedSeverity = 'error' | 'warning' | 'information' | 'hint';

/** A diagnostic in the shape the adapter needs, with positions already clamped to the text. */
export interface MappedDiagnostic {
  readonly severity: MappedSeverity;
  readonly message: string;
  readonly code: string;
  readonly start: Position;
  readonly end: Position;
}

/**
 * Why a document is not analysed.
 *
 * Returned rather than only a boolean so the adapter can log the reason once: "the dialect is unknown"
 * and "the file is too large" look identical from the Problems panel, which is exactly the confusion
 * this enum exists to prevent.
 */
export type AnalyzeSkipReason =
  | 'not-sql'
  | 'not-file'
  | 'not-ready'
  | 'no-dialect'
  | 'too-large';

export interface AnalyzeDecision {
  readonly analyze: boolean;
  readonly reason?: AnalyzeSkipReason;
}

export interface ShouldAnalyzeInput {
  readonly languageId: string;
  readonly scheme: string;
  readonly initialized: boolean;
  readonly dialect: string | undefined;
  readonly textLength: number;
}

/**
 * Character ceiling for a document that is analysed.
 *
 * The analyzer's own contract allows up to 8 MiB per request, but a keystroke-triggered request at that
 * size is a latency problem before it is a protocol problem: this keeps the debounced pass over a
 * normal script (a few thousand lines) and refuses the generated-file case, where red dots on a 40 MB
 * dump would be noise anyway.
 */
export const MAX_ANALYZED_CHARACTERS = 200_000;

/**
 * Decides whether a document should be sent for analysis.
 *
 * The order is deliberate: the cheapest questions first, and `not-ready` before `no-dialect` because a
 * missing analyzer is the common case and should not be reported as a dialect problem.
 */
export function shouldAnalyze(input: ShouldAnalyzeInput): AnalyzeDecision {
  if (input.languageId !== 'sql') {
    return { analyze: false, reason: 'not-sql' };
  }
  if (input.scheme !== 'file') {
    // Untitled documents are excluded on purpose: a query being typed in a scratch buffer has no file
    // to attach problems to, and the analyzer's `workspaceRoot` is meaningless for one.
    return { analyze: false, reason: 'not-file' };
  }
  if (!input.initialized) {
    return { analyze: false, reason: 'not-ready' };
  }
  if (!input.dialect) {
    // No dialect means "do not guess": an Oracle script analysed as PostgreSQL would grow red dots on
    // SQL the user wrote correctly, which is the failure this project refuses.
    return { analyze: false, reason: 'no-dialect' };
  }
  if (input.textLength > MAX_ANALYZED_CHARACTERS) {
    return { analyze: false, reason: 'too-large' };
  }
  return { analyze: true };
}

/**
 * Turns the analyzer's diagnostics into the adapter's shape.
 *
 * Diagnostics that cannot be placed at all are dropped rather than guessed at: a missing or non-finite
 * position would otherwise become a squiggle at 1:1 on a line the user wrote correctly.
 */
export function mapDiagnostics(
  diagnostics: readonly Diagnostic[] | undefined,
  text: string,
): MappedDiagnostic[] {
  if (!diagnostics || diagnostics.length === 0) {
    return [];
  }
  const lines = splitLines(text);
  const mapped: MappedDiagnostic[] = [];
  for (const diagnostic of diagnostics) {
    if (!diagnostic?.range) {
      continue;
    }
    const start = clampPosition(lines, diagnostic.range.start);
    const reportedEnd = clampPosition(lines, diagnostic.range.end);
    // An empty range is a caret; an inverted one (end before start) would make VS Code draw a
    // zero-width or backwards squiggle, so it is collapsed onto the start.
    const end = isAfter(reportedEnd, start) ? reportedEnd : start;
    mapped.push({
      severity: normaliseSeverity(diagnostic.severity),
      message: messageOf(diagnostic),
      code: diagnostic.code || 'SQL',
      start,
      end,
    });
  }
  return mapped;
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

/** Lines with the `\r` of a CRLF removed, because a position's `character` never counts it. */
function splitLines(text: string): readonly string[] {
  return text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

function clampPosition(lines: readonly string[], position: Position | undefined): Position {
  const line = finite(position?.line, 0);
  const character = finite(position?.character, 0);

  if (line < 0) {
    return { line: 0, character: 0 };
  }
  if (line >= lines.length) {
    const last = Math.max(0, lines.length - 1);
    return { line: last, character: lines[last]?.length ?? 0 };
  }
  const length = lines[line]?.length ?? 0;
  return { line, character: Math.min(character, length) };
}

function finite(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function isAfter(candidate: Position, reference: Position): boolean {
  return candidate.line > reference.line ||
    (candidate.line === reference.line && candidate.character > reference.character);
}

function normaliseSeverity(severity: string | undefined): MappedSeverity {
  switch ((severity ?? '').toLowerCase()) {
    case 'error':
      return 'error';
    case 'warning':
    case 'warn':
      return 'warning';
    case 'info':
    case 'information':
      return 'information';
    case 'hint':
      return 'hint';
    default:
      // Never promote an unknown severity to an error: a red dot the analyzer did not ask for is
      // worse than a warning it did.
      return 'warning';
  }
}

function messageOf(diagnostic: Diagnostic): string {
  const message = typeof diagnostic.message === 'string' ? diagnostic.message.trim() : '';
  return message.length > 0 ? message : diagnostic.code || 'SQL problem';
}

// ---------------------------------------------------------------------------
// debounce
// ---------------------------------------------------------------------------

/** The two timer functions the debouncer needs, injectable so a test need not wait in real time. */
export interface TimerApi {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface Debouncer {
  /** Replaces any pending run with this one, restarting the delay. */
  schedule(run: () => void): void;
  /** Drops the pending run, if there is one. */
  cancel(): void;
}

const defaultTimers: TimerApi = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * Coalesces rapid changes into one run.
 *
 * A single pending slot rather than a queue: a keystroke that arrives before the previous pass started
 * makes that pass pointless, and analysis is over the whole document anyway.
 */
export function createDebouncer(delayMs: number, timers: TimerApi = defaultTimers): Debouncer {
  let handle: unknown;
  let pending: (() => void) | undefined;

  const cancel = (): void => {
    if (handle !== undefined) {
      timers.clearTimeout(handle);
      handle = undefined;
    }
    pending = undefined;
  };

  return {
    schedule(run: () => void): void {
      pending = run;
      if (handle !== undefined) {
        timers.clearTimeout(handle);
      }
      handle = timers.setTimeout(() => {
        handle = undefined;
        const callback = pending;
        pending = undefined;
        callback?.();
      }, Math.max(0, delayMs));
    },
    cancel,
  };
}
