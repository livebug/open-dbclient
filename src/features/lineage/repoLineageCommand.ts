import * as vscode from 'vscode';

import { Config } from '../../constants.ts';
import type { AnalyzerClient } from '../../analyzer/AnalyzerClient.ts';
import { dialectForScript } from '../../analyzer/dialect.ts';
import type { ConnectionService } from '../../service/ConnectionService.ts';
import type { SqlEditorBinding } from '../../service/SqlEditorBinding.ts';
import type { VirtualDocumentProvider } from '../../util/VirtualDocuments.ts';
import { t } from '../../util/i18n.ts';
import { describeError, log } from '../../util/logger.ts';
import type { LineageView } from './LineageView.ts';
import { renderQueryReport, renderRepoScanReport } from './lineageReport.ts';

export interface RepoLineageDependencies {
  readonly getRuntime: () => { readonly client: AnalyzerClient } | undefined;
  readonly binding: SqlEditorBinding;
  readonly connections: ConnectionService;
  readonly virtualDocuments: VirtualDocumentProvider;
  readonly view: LineageView;
}

function requireRuntime(deps: RepoLineageDependencies): { readonly client: AnalyzerClient } | undefined {
  const runtime = deps.getRuntime();
  if (!runtime || !runtime.client.isReady || !runtime.client.isInitialized) {
    void vscode.window.showErrorMessage(
      t(
        'The SQL analyzer is not running. Turn on "{0}" and make sure the sql-analyzer binary is installed.',
        Config.analyzerEnabled,
      ),
    );
    return undefined;
  }
  return runtime;
}

async function showReport(
  deps: RepoLineageDependencies,
  name: string,
  content: string,
): Promise<void> {
  const report = await deps.virtualDocuments.show(name, 'md', content);
  try {
    await vscode.commands.executeCommand('markdown.showPreviewToSide', report.uri);
  } catch {
    // The Markdown text is open either way; a missing preview command is not fatal.
  }
}

/** Uses the active SQL file's dialect when one is known; otherwise asks the user. */
async function chooseDialect(
  client: AnalyzerClient,
  deps: RepoLineageDependencies,
): Promise<string | undefined> {
  const document = vscode.window.activeTextEditor?.document;
  if (document?.languageId === 'sql') {
    const profile = deps.binding.resolve(document);
    const product = profile
      ? deps.connections.capabilities(profile.id)?.databaseProductName
      : undefined;
    const active = dialectForScript(document.getText(), product);
    if (active) {
      return active;
    }
  }
  const info = await client.info();
  return vscode.window.showQuickPick(info.dialects, {
    title: t('Choose the SQL dialect to scan with'),
  });
}

/** Scans the workspace folder and builds the cross-script lineage index. */
export async function scanSqlRepository(deps: RepoLineageDependencies): Promise<void> {
  const runtime = requireRuntime(deps);
  if (!runtime) {
    return;
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    void vscode.window.showErrorMessage(t('Open a folder to scan.'));
    return;
  }
  let root = folders[0].uri.fsPath;
  if (folders.length > 1) {
    const choice = await vscode.window.showQuickPick(
      folders.map((folder) => ({
        label: folder.name,
        description: folder.uri.fsPath,
        root: folder.uri.fsPath,
      })),
      { title: t('Choose a folder to scan') },
    );
    if (!choice) {
      return;
    }
    root = choice.root;
  }

  const dialect = await chooseDialect(runtime.client, deps).catch(() => undefined);
  if (!dialect) {
    return;
  }

  try {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('Scanning SQL repository...'),
        cancellable: false,
      },
      () => runtime.client.repoScan(root, dialect),
    );
    const title = root.split(/[\\/]/).filter(Boolean).pop() ?? root;
    deps.view.showProject({
      result,
      title,
      subtitle: root,
      report: renderRepoScanReport(result),
    });
  } catch (error) {
    log.debug(`Could not scan the SQL repository: ${describeError(error)}`);
    void vscode.window.showErrorMessage(
      t('Could not scan the SQL repository: {0}', describeError(error)),
    );
  }
}

const QUERY_KINDS = [
  { kind: 'upstream', label: () => t('Upstream') },
  { kind: 'downstream', label: () => t('Downstream') },
  { kind: 'trace', label: () => t('Trace') },
  { kind: 'impact', label: () => t('Impact') },
  { kind: 'search', label: () => t('Search') },
  { kind: 'orphans', label: () => t('Orphans') },
] as const;

/** Queries the last repository index for upstream/downstream/impact information. */
export async function querySqlImpact(deps: RepoLineageDependencies): Promise<void> {
  const runtime = requireRuntime(deps);
  if (!runtime) {
    return;
  }

  const choice = await vscode.window.showQuickPick(
    QUERY_KINDS.map((item) => ({ label: item.label(), queryKind: item.kind })),
    { title: t('Choose the lineage query') },
  );
  if (!choice) {
    return;
  }
  const kind = choice.queryKind;

  let target = '';
  if (kind !== 'orphans') {
    const input = await vscode.window.showInputBox({
      title: t('SQL lineage target'),
      prompt: t('Table or column name (schema.table[.column])'),
    });
    if (input === undefined) {
      return;
    }
    target = input.trim();
    if (!target) {
      void vscode.window.showErrorMessage(t('A target is required.'));
      return;
    }
  }

  let depth: number | undefined;
  if (kind === 'impact') {
    const input = await vscode.window.showInputBox({
      title: t('Maximum depth'),
      value: '3',
      validateInput: (value) =>
        /^\d+$/.test(value.trim()) && Number(value) > 0 ? undefined : t('Enter a positive whole number.'),
    });
    if (input === undefined) {
      return;
    }
    depth = Math.max(1, Number(input));
  }

  try {
    const result = await runtime.client.queryLineage(kind, target, { depth });
    await showReport(deps, 'sql-lineage-query', renderQueryReport(kind, target, result));
  } catch (error) {
    log.debug(`Could not analyze SQL impact: ${describeError(error)}`);
    void vscode.window.showErrorMessage(
      t('Could not analyze SQL impact: {0}', describeError(error)),
    );
  }
}
