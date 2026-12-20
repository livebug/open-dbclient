import * as vscode from 'vscode';

import { Config } from '../../constants.ts';
import type { AnalyzerClient } from '../../analyzer/AnalyzerClient.ts';
import { dialectForScript } from '../../analyzer/dialect.ts';
import type { ConnectionService } from '../../service/ConnectionService.ts';
import type { SqlEditorBinding } from '../../service/SqlEditorBinding.ts';
import { t } from '../../util/i18n.ts';
import { describeError, log } from '../../util/logger.ts';
import type { LineageView } from './LineageView.ts';
import { renderLineageReport } from './lineageReport.ts';

export interface LineageDependencies {
  readonly getRuntime: () => { readonly client: AnalyzerClient } | undefined;
  readonly binding: SqlEditorBinding;
  readonly connections: ConnectionService;
  readonly view: LineageView;
}

/** Shows table/column lineage for the active SQL file in the interactive Lineage view. */
export async function showSqlLineage(deps: LineageDependencies): Promise<void> {
  const document = vscode.window.activeTextEditor?.document;
  if (!document || document.languageId !== 'sql') {
    void vscode.window.showErrorMessage(t('Open a SQL file first.'));
    return;
  }

  const runtime = deps.getRuntime();
  if (!runtime || !runtime.client.isReady || !runtime.client.isInitialized) {
    void vscode.window.showErrorMessage(
      t(
        'The SQL analyzer is not running. Turn on "{0}" and make sure the sql-analyzer binary is installed.',
        Config.analyzerEnabled,
      ),
    );
    return;
  }

  const text = document.getText();
  const profile = deps.binding.resolve(document);
  const connectionId = profile?.id;
  const product = connectionId
    ? deps.connections.capabilities(connectionId)?.databaseProductName
    : undefined;
  const dialect = dialectForScript(text, product);
  if (!dialect) {
    void vscode.window.showErrorMessage(
      t(
        'No SQL dialect could be determined for this file. Add a connection or a -- @dialect directive.',
      ),
    );
    return;
  }

  try {
    const lineage = await runtime.client.lineage(text, dialect, {
      connectionId: connectionId ?? '',
    });
    if (lineage.nodes.length === 0 && lineage.edges.length === 0) {
      deps.view.showEmpty();
      void vscode.window.showInformationMessage(t('No lineage is available for this script.'));
      return;
    }
    const relative = vscode.workspace.asRelativePath(document.uri, false);
    const scriptName = relative.split(/[\\/]/).pop() ?? relative;
    deps.view.showScript({
      lineage,
      scriptName,
      title: scriptName,
      subtitle: relative !== scriptName ? relative : undefined,
      scriptPath: document.uri.fsPath,
      report: renderLineageReport(lineage),
    });
  } catch (error) {
    log.debug(`Could not read SQL lineage: ${describeError(error)}`);
    void vscode.window.showErrorMessage(t('Could not read SQL lineage: {0}', describeError(error)));
  }
}
