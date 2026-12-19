import * as vscode from 'vscode';

import type { AnalyzerClient } from '../../analyzer/AnalyzerClient.ts';
import { dialectForScript } from '../../analyzer/dialect.ts';
import type { ConnectionService } from '../../service/ConnectionService.ts';
import type { SqlEditorBinding } from '../../service/SqlEditorBinding.ts';
import { describeError, log } from '../../util/logger.ts';

export interface SqlFormatDependencies {
  readonly getRuntime: () => { readonly client: AnalyzerClient } | undefined;
  readonly binding: SqlEditorBinding;
  readonly connections: ConnectionService;
}

/**
 * Registers formatting for SQL documents, backed by the Go analyzer.
 *
 * The provider fails open: with no analyzer, no known dialect, or a failed request, formatting
 * is a no-op. The analyzer is the only SQL formatter here; falling back to a TypeScript rewrite
 * would silently produce output that disagrees with the dialect.
 */
export function registerSqlFormatProvider(deps: SqlFormatDependencies): vscode.Disposable {
  return vscode.languages.registerDocumentFormattingEditProvider(
    { language: 'sql' },
    {
      async provideDocumentFormattingEdits(
        document: vscode.TextDocument,
        options: vscode.FormattingOptions,
      ): Promise<vscode.TextEdit[] | undefined> {
        const runtime = deps.getRuntime();
        if (!runtime || !runtime.client.isReady || !runtime.client.isInitialized) {
          return undefined;
        }
        const text = document.getText();
        const profile = deps.binding.resolve(document);
        const product = profile
          ? deps.connections.capabilities(profile.id)?.databaseProductName
          : undefined;
        const dialect = dialectForScript(text, product);
        if (!dialect) {
          return undefined;
        }
        const indent = options.insertSpaces
          ? ' '.repeat(Math.max(1, options.tabSize))
          : '\t';
        try {
          const formatted = await runtime.client.format(text, dialect, indent);
          if (formatted === text) {
            return [];
          }
          const fullRange = new vscode.Range(document.positionAt(0), document.positionAt(text.length));
          return [vscode.TextEdit.replace(fullRange, formatted)];
        } catch (error) {
          log.debug(`Could not format SQL: ${describeError(error)}`);
          return undefined;
        }
      },
    },
  );
}
