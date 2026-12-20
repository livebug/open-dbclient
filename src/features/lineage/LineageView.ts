import * as vscode from 'vscode';

import type { Lineage, RepoScanResult } from '../../analyzer/protocol';
import { Commands } from '../../constants';
import type { VirtualDocumentProvider } from '../../util/VirtualDocuments';
import { currentLocale, t } from '../../util/i18n';
import { describeError, log } from '../../util/logger';
import {
  buildProjectGraph,
  buildScriptGraph,
  type LineageGraphPayload,
  type LineageWebviewMessage,
  type LineageWebviewState,
} from './lineageGraphModel';

/** What the view remembers between webview resolutions: data, report and file lookup. */
interface ViewMemory {
  state: LineageWebviewState | null;
  report?: { readonly name: string; readonly content: string };
  readonly files: Map<string, string>;
  scriptName?: string;
  scriptPath?: string;
  mode: 'script' | 'project';
}

export interface ScriptGraphInput {
  readonly lineage: Lineage;
  readonly scriptName: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly scriptPath?: string;
  readonly report: string;
}

export interface ProjectGraphInput {
  readonly result: RepoScanResult;
  readonly title: string;
  readonly subtitle?: string;
  readonly report: string;
}

/**
 * The interactive lineage view, a tab in the bottom panel next to Variables (like dbt's LINEAGE
 * tab). Commands feed it either the active script's table/column lineage or the repository graph
 * produced by `analyzer.repoScan`; it keeps the data so reopening the tab or clicking Refresh shows
 * the same graph again.
 */
export class LineageView implements vscode.WebviewViewProvider, vscode.Disposable {
  /** Must match the view contributed in `package.json`. */
  static readonly viewType = 'open-dbclient.lineage';

  private view: vscode.WebviewView | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly memory: ViewMemory = {
    state: null,
    files: new Map<string, string>(),
    mode: 'script',
  };

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly virtualDocuments: VirtualDocumentProvider,
  ) {}

  // -------------------------------------------------------------------------
  // data in
  // -------------------------------------------------------------------------

  /** Shows the lineage graph of one script; the Markdown report remains available from the view. */
  showScript(input: ScriptGraphInput): void {
    const graph: LineageGraphPayload = buildScriptGraph(input.lineage, {
      title: input.title,
      ...(input.subtitle ? { subtitle: input.subtitle } : {}),
      scriptName: input.scriptName,
    });
    this.memory.mode = 'script';
    this.memory.scriptName = input.scriptName;
    this.memory.scriptPath = input.scriptPath;
    this.memory.files.clear();
    if (input.scriptPath) {
      this.memory.files.set(input.scriptName, input.scriptPath);
    }
    this.memory.report = { name: 'sql-lineage', content: input.report };
    this.memory.state = { graph, hasReport: true };
    this.push();
    void this.reveal();
  }

  /** Shows the repository-level graph from the latest scan. */
  showProject(input: ProjectGraphInput): void {
    const graph: LineageGraphPayload = buildProjectGraph(input.result.graph, input.result.files, {
      title: input.title,
      ...(input.subtitle ? { subtitle: input.subtitle } : {}),
    });
    this.memory.mode = 'project';
    this.memory.scriptName = undefined;
    this.memory.scriptPath = undefined;
    this.memory.files.clear();
    for (const file of input.result.files) {
      this.memory.files.set(file.script, file.path);
    }
    this.memory.report = { name: 'sql-repo-scan', content: input.report };
    this.memory.state = { graph, hasReport: true };
    this.push();
    void this.reveal();
  }

  /** Clears the graph and shows the empty state (e.g. the active script has no lineage). */
  showEmpty(): void {
    this.memory.state = null;
    this.memory.report = undefined;
    this.memory.files.clear();
    this.memory.scriptName = undefined;
    this.memory.scriptPath = undefined;
    this.push();
    void this.reveal();
  }

  // -------------------------------------------------------------------------
  // webview lifecycle
  // -------------------------------------------------------------------------

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
    };
    view.webview.html = this.html(view.webview);

    this.disposables.push(
      view.webview.onDidReceiveMessage((raw: unknown) => {
        const message = raw as LineageWebviewMessage | undefined;
        if (!message || typeof message.type !== 'string') {
          return;
        }
        switch (message.type) {
          case 'ready':
            log.debug('The lineage view is ready');
            this.push();
            break;
          case 'refresh':
            void this.refresh();
            break;
          case 'openReport':
            void this.openReport();
            break;
          case 'openScript':
            void this.openScript(message.script);
            break;
          case 'runCommand':
            void this.runCommand(message.command);
            break;
          default:
            break;
        }
      }),
      view.onDidDispose(() => {
        this.view = undefined;
      }),
    );

    this.push();
  }

  /** Brings the view's tab forward, with or without a resolved WebviewView. */
  async reveal(): Promise<void> {
    if (this.view) {
      this.view.show(false);
      return;
    }
    try {
      await vscode.commands.executeCommand(`${LineageView.viewType}.focus`);
    } catch (error) {
      log.warn(`Could not reveal the lineage view: ${describeError(error)}`);
    }
  }

  private push(): void {
    if (!this.view) {
      return;
    }
    const nodes = this.memory.state?.graph.nodes.length ?? 0;
    this.view.description = nodes > 0 ? t('{0} node(s)', nodes) : undefined;
    void this.view.webview.postMessage({
      type: 'state',
      state: this.memory.state,
      locale: currentLocale(),
    });
  }

  private async refresh(): Promise<void> {
    const command = this.memory.mode === 'project' ? Commands.scanRepository : Commands.showLineage;
    await vscode.commands.executeCommand(command);
  }

  private async runCommand(command: 'showLineage' | 'scanRepository'): Promise<void> {
    await vscode.commands.executeCommand(command === 'scanRepository' ? Commands.scanRepository : Commands.showLineage);
  }

  private async openReport(): Promise<void> {
    const report = this.memory.report;
    if (!report) {
      return;
    }
    try {
      const document = await this.virtualDocuments.show(report.name, 'md', report.content);
      try {
        await vscode.commands.executeCommand('markdown.showPreviewToSide', document.uri);
      } catch {
        // The Markdown text is open either way; a missing preview command is not fatal.
      }
    } catch (error) {
      log.debug(`Could not open the lineage report: ${describeError(error)}`);
    }
  }

  private async openScript(script?: string): Promise<void> {
    const name = script ?? this.memory.scriptName;
    const path = (name ? this.memory.files.get(name) : undefined) ?? (script ? undefined : this.memory.scriptPath);
    if (!path) {
      if (name) {
        void vscode.window.showInformationMessage(t('Could not find the script file for {0}.', name));
      }
      return;
    }
    try {
      await vscode.window.showTextDocument(vscode.Uri.file(path), { preview: false });
    } catch (error) {
      log.debug(`Could not open the script ${path}: ${describeError(error)}`);
      void vscode.window.showErrorMessage(t('Could not open {0}: {1}', name ?? path, describeError(error)));
    }
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
    this.view = undefined;
  }

  private html(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'media', 'lineage', 'main.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'media', 'lineage', 'style.css'),
    );
    const nonce = createNonce();
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `font-src ${webview.cspSource}`,
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="${currentLocale()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${styleUri}" rel="stylesheet">
<title>${t('SQL Lineage')}</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

/** A fresh nonce for the content security policy. */
function createNonce(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let nonce = '';
  for (let i = 0; i < 32; i++) {
    nonce += alphabet.charAt(Math.floor(Math.random() * alphabet.length));
  }
  return nonce;
}
