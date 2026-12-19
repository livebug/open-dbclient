import * as vscode from 'vscode';

import type { AnalyzerLogger } from './AnalyzerProcess';
import type { AnalyzerDialect } from './dialect';
import {
  createDebouncer,
  mapDiagnostics,
  shouldAnalyze,
  type Debouncer,
  type MappedDiagnostic,
  type MappedSeverity,
} from './diagnostics';
import type { AnalyzeResult } from './protocol';

/** How long typing has to pause before the document is analysed. */
const DEFAULT_DEBOUNCE_MS = 300;

export interface AnalyzerDiagnosticsOptions {
  /** Runs `analyzer.analyze`. Throws when the analyzer is unavailable. */
  readonly analyze: (
    text: string,
    dialect: AnalyzerDialect,
    signal: AbortSignal,
    connectionId?: string,
  ) => Promise<AnalyzeResult>;
  /** The connection the document is bound to, so the analyzer can receive column metadata. */
  readonly connectionFor?: (document: vscode.TextDocument) => string | undefined;
  /**
   * True when the analyzer is enabled, running and has completed its handshake.
   *
   * Read rather than pushed, so the controller cannot end up analysing against a client the extension
   * has already torn down.
   */
  readonly isReady: () => boolean;
  /** The dialect for a document: its `-- @dialect` directive, then its connection's product name. */
  readonly dialectFor: (document: vscode.TextDocument) => AnalyzerDialect | undefined;
  readonly logger?: AnalyzerLogger;
  readonly debounceMs?: number;
}

const SEVERITIES: Record<MappedSeverity, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  information: vscode.DiagnosticSeverity.Information,
  hint: vscode.DiagnosticSeverity.Hint,
};

/**
 * Puts the analyzer's diagnostics into the Problems panel.
 *
 * The rules live in `diagnostics.ts`; this class only owns what needs the extension host: a
 * `DiagnosticCollection`, the document listeners, and the debounce that keeps a keystroke from becoming
 * a request.
 *
 * Two behaviours are worth stating because they are what a user notices:
 *
 * - **Only one document's problems are shown.** Switching tabs clears the previous file's squiggles
 *   before the new pass, so a tab switch never shows a file's problems while its content is stale.
 * - **A failed pass clears rather than keeps.** A timeout, a crashed analyzer, a document that became
 *   too large: the old diagnostics are removed and a debug line is written. Keeping them is how a user
 *   ends up staring at a red dot the analyzer no longer stands behind.
 */
export class AnalyzerDiagnostics implements vscode.Disposable {
  private readonly collection: vscode.DiagnosticCollection;
  private readonly debouncer: Debouncer;
  private readonly disposables: vscode.Disposable[] = [];
  private available = false;
  private disposed = false;
  /** Bumped per pass, so a slow reply for an older document version is dropped. */
  private token = 0;
  private inFlight: AbortController | undefined;
  private pendingUri: vscode.Uri | undefined;
  private shownUri: vscode.Uri | undefined;

  constructor(private readonly options: AnalyzerDiagnosticsOptions) {
    this.collection = vscode.languages.createDiagnosticCollection('sql-analyzer');
    this.debouncer = createDebouncer(options.debounceMs ?? DEFAULT_DEBOUNCE_MS);

    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument((event) => {
        // Only the document in front of the user: one debounce slot cannot serve several files, and
        // analysing a file nobody is looking at is work with no visible result.
        if (event.document === vscode.window.activeTextEditor?.document) {
          this.schedule(event.document);
        }
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.clearShown();
        if (editor) {
          this.schedule(editor.document);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        const key = document.uri.toString();
        if (this.pendingUri?.toString() === key) {
          this.debouncer.cancel();
          this.pendingUri = undefined;
        }
        this.clearDocument(document.uri);
      }),
    );
  }

  /**
   * Turns analysis on or off.
   *
   * Off is also called when the analyzer stops, crashes or is turned off in settings: every diagnostic
   * is removed at once, because a red dot from a process that is gone is a lie the user cannot clear.
   */
  setAvailable(available: boolean): void {
    if (this.disposed) {
      return;
    }
    if (!available) {
      this.available = false;
      this.debouncer.cancel();
      this.pendingUri = undefined;
      this.inFlight?.abort();
      this.inFlight = undefined;
      // Any reply still on its way belongs to a run whose verdict no longer applies.
      this.token++;
      this.collection.clear();
      this.shownUri = undefined;
      return;
    }
    if (this.available) {
      return;
    }
    this.available = true;
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      this.schedule(editor.document);
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.debouncer.cancel();
    this.inFlight?.abort();
    this.inFlight = undefined;
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
    this.collection.dispose();
    this.shownUri = undefined;
  }

  // ------------------------------------------------------------------
  // analysis
  // ------------------------------------------------------------------

  private schedule(document: vscode.TextDocument): void {
    if (!this.available || this.disposed) {
      return;
    }
    this.pendingUri = document.uri;
    this.debouncer.schedule(() => {
      this.pendingUri = undefined;
      void this.run(document);
    });
  }

  private async run(document: vscode.TextDocument): Promise<void> {
    if (!this.available || this.disposed || document.isClosed) {
      return;
    }

    const text = document.getText();
    const dialect = this.options.dialectFor(document);
    const decision = shouldAnalyze({
      languageId: document.languageId,
      scheme: document.uri.scheme,
      initialized: this.options.isReady(),
      dialect,
      textLength: text.length,
    });
    if (!decision.analyze || !dialect) {
      // A document that stopped being analysable - the directive was deleted, the file grew past the
      // ceiling - must not keep the diagnostics its previous content earned.
      this.clearDocument(document.uri);
      this.options.logger?.debug(`The SQL document was not analysed (${decision.reason ?? 'no dialect'})`);
      return;
    }

    const connectionId = this.options.connectionFor?.(document);
    const version = document.version;
    const token = ++this.token;
    this.inFlight?.abort();
    const controller = new AbortController();
    this.inFlight = controller;

    try {
      const result = await this.options.analyze(text, dialect, controller.signal, connectionId);
      if (!this.isCurrent(token, document, version, controller)) {
        return;
      }
      this.dropOtherDocuments(document.uri);
      const mapped = mapDiagnostics(result.diagnostics, text);
      this.collection.set(document.uri, mapped.map(toVscodeDiagnostic));
      this.shownUri = document.uri;
    } catch (error) {
      if (!this.isCurrent(token, document, version, controller)) {
        return;
      }
      this.clearDocument(document.uri);
      if (controller.signal.aborted) {
        // Superseded by a newer pass, not a failure: the new pass will report.
        return;
      }
      // Debug only: a missing or slow analyzer is an expected state, not something to interrupt for.
      this.options.logger?.debug(
        `SQL diagnostics were cleared because the analyzer did not answer: ${describe(error)}`,
      );
    } finally {
      if (this.inFlight === controller) {
        this.inFlight = undefined;
      }
    }
  }

  private isCurrent(
    token: number,
    document: vscode.TextDocument,
    version: number,
    controller: AbortController,
  ): boolean {
    return (
      !this.disposed &&
      this.available &&
      token === this.token &&
      document.version === version &&
      !controller.signal.aborted
    );
  }

  private dropOtherDocuments(uri: vscode.Uri): void {
    if (!this.shownUri || this.shownUri.toString() === uri.toString()) {
      return;
    }
    this.collection.delete(this.shownUri);
    this.shownUri = undefined;
  }

  private clearShown(): void {
    if (this.shownUri) {
      this.collection.delete(this.shownUri);
      this.shownUri = undefined;
    }
  }

  private clearDocument(uri: vscode.Uri): void {
    this.collection.delete(uri);
    if (this.shownUri?.toString() === uri.toString()) {
      this.shownUri = undefined;
    }
  }
}

function toVscodeDiagnostic(mapped: MappedDiagnostic): vscode.Diagnostic {
  const diagnostic = new vscode.Diagnostic(
    new vscode.Range(
      mapped.start.line,
      mapped.start.character,
      mapped.end.line,
      mapped.end.character,
    ),
    mapped.message,
    SEVERITIES[mapped.severity],
  );
  diagnostic.code = mapped.code;
  // Shows up in the Problems panel's "Source" column, which is how a user tells an analyzer problem
  // from one another extension reported.
  diagnostic.source = 'sql-analyzer';
  return diagnostic;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
