/**
 * The check a write-back statement passes before it reaches the clipboard.
 *
 * The result grid writes `INSERT` / `UPDATE` / `DELETE` statements straight onto the clipboard, which is
 * the moment a typo in a value or a half-applied edit becomes something the user will paste into a
 * database. `analyzer.validate` is a syntax and dialect check for exactly that moment: it is the only
 * check available offline, and it is enough to catch the mistakes the grid itself can introduce.
 *
 * Three rules, all of them about not getting in the way:
 *
 * 1. **No analyzer, no dialect, no opinion.** The gate is open when the binary is missing, when the
 *    dialect is unknown, or when the feature is off. Copying SQL must work exactly as it did before
 *    the analyzer existed.
 * 2. **Fail open.** A timeout, a crash, a protocol mismatch: the copy proceeds. Blocking a copy because
 *    a helper process did not answer would turn an accelerator into a hard dependency.
 * 3. **Only syntax.** The statement names a table the user is about to create in the same script, so a
 *    "unknown table" verdict is expected and irrelevant. The server is asked not to report it, and a
 *    diagnostic that is not `error` severity does not block here either.
 *
 * Kept free of `vscode` and of `node:` imports so the rules above are testable directly.
 */

import type { Diagnostic, ValidateResult } from '../analyzer/protocol.ts';
import { t } from '../util/i18n.ts';

/**
 * What this module needs from the analyzer.
 *
 * A narrow interface on purpose: the extension's facade implements it by forwarding to the live client,
 * and `available` is read at call time so switching the analyzer off takes effect on the next copy
 * rather than on the next window.
 */
export interface WritebackGate {
  readonly available: boolean;
  validate(text: string, dialect: string): Promise<ValidateResult>;
}

/** Deadline for the gate. A second opinion that takes longer than this is not worth the wait. */
export const WRITEBACK_TIMEOUT_MS = 2_000;

export interface WritebackCheck {
  /** The generated SQL. */
  readonly sql: string;
  /** The dialect to analyse it as, or undefined when the connection's dialect is unknown. */
  readonly dialect: string | undefined;
  /** The analyzer, or undefined when it is disabled or not installed. */
  readonly gate: WritebackGate | undefined;
  readonly timeoutMs?: number;
}

/** The verdict, in the shape the caller needs: whether to copy, and what to say when it does not. */
export interface WritebackVerdict {
  readonly allowed: boolean;
  /** Empty when allowed; otherwise the sentence to show instead of copying. */
  readonly message?: string;
  /** The syntax errors that blocked the copy, for the caller to log or point at. */
  readonly diagnostics?: readonly Diagnostic[];
  /** True when no real check happened: no gate, no dialect, or the analyzer did not answer. */
  readonly skipped: boolean;
}

/**
 * Runs the gate.
 *
 * Never throws. A caller on the copy path should be able to `await` the result and branch, without a
 * `try` that exists only to preserve today's behaviour.
 */
export async function checkWriteback(input: WritebackCheck): Promise<WritebackVerdict> {
  if (!input.gate || !input.gate.available) {
    return { allowed: true, skipped: true };
  }
  if (!input.dialect) {
    // No dialect means the connection could not be identified. Analysing as some default would report
    // syntax the user never wrote, which is the failure this project explicitly refuses.
    return { allowed: true, skipped: true };
  }

  let result: ValidateResult;
  try {
    result = await withTimeout(input.gate.validate(input.sql, input.dialect), input.timeoutMs ?? WRITEBACK_TIMEOUT_MS);
  } catch {
    // Unavailable, timed out, crashed, spoke a protocol this client does not understand: all the same
    // verdict. A copy that cannot be checked still gets copied.
    return { allowed: true, skipped: true };
  }

  const errors = (result.diagnostics ?? []).filter((diagnostic) => diagnostic.severity === 'error');
  if (result.valid && errors.length === 0) {
    return { allowed: true, skipped: false };
  }

  const blocking = errors.length > 0 ? errors : (result.diagnostics ?? []);
  const first = blocking[0];
  const message = first
    ? t(
        'The SQL analyzer rejected the generated statement; nothing was copied. Line {0}: {1}',
        first.range.start.line + 1,
        first.message,
      )
    : t('The SQL analyzer rejected the generated statement; nothing was copied.');

  return { allowed: false, message, diagnostics: blocking, skipped: false };
}

/**
 * Races a promise against a deadline.
 *
 * The rejection is a plain `Error`: the caller treats every failure the same, and using the protocol's
 * `TIMEOUT` code here would suggest the server reported it.
 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) {
    return promise;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`The SQL analyzer did not answer within ${timeoutMs} ms.`)), timeoutMs);
        // The copy path must not keep the extension host alive for a check nobody is waiting on.
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
