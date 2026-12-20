import * as vscode from 'vscode';

import { Commands, Config, ContextKeys, VIEW_CONNECTIONS, VIEW_HISTORY } from './constants';
import { JdbcBridge } from './bridge/JdbcBridge';
import { Methods } from './bridge/protocol';
import { DriverManager } from './driver/DriverManager';
import { ConnectionStore } from './model/ConnectionStore';
import { ConnectionService } from './service/ConnectionService';
import { ConnectionTemplates } from './features/connection-form/ConnectionTemplates';
import { ExportService } from './service/ExportService';
import { MetadataService } from './service/MetadataService';
import { QueryHistoryStore } from './features/history/QueryHistoryStore';
import { SqlEditorBinding } from './service/SqlEditorBinding';
import { DatabaseTreeProvider } from './features/metadata-tree/DatabaseTreeProvider';
import { HistoryTreeProvider } from './features/history/HistoryTreeProvider';
import { HealthMonitor } from './features/health/HealthMonitor';
import { MetadataCache } from './features/completion/metadataCache';
import { SqlCompletionProvider } from './features/completion/completionProvider';
import { SqlCodeLensProvider } from './sql/codeLensProvider';
import { VariableService } from './features/variables/VariableService';
import { VariablesView } from './features/variables/VariablesView';
import { VirtualDocumentProvider } from './util/VirtualDocuments';
import { JavaNotFoundError } from './bridge/JavaLocator';
import {
  AnalyzerProcess,
  resolveAnalyzerBinary,
  type AnalyzerDisposable,
  type AnalyzerLogger,
} from './analyzer/AnalyzerProcess';
import { AnalyzerClient } from './analyzer/AnalyzerClient';
import { AnalyzerDiagnostics } from './analyzer/diagnosticsController';
import { catalogTableOf, missingRequiredTables, qualifiedRequiredTable, requiredTableKey } from './analyzer/catalog';
import { dialectForScript } from './analyzer/dialect';
import { showSqlLineage } from './features/lineage/lineageCommand';
import { LineageView } from './features/lineage/LineageView';
import { querySqlImpact, scanSqlRepository } from './features/lineage/repoLineageCommand';
import { registerSqlFormatProvider } from './features/format/SqlFormatProvider';
import { WRITEBACK_TIMEOUT_MS, type WritebackGate } from './sql/validateWriteback';
import { registerConnectionCommands, setDriverContext } from './commands/connectionCommands';
import { registerQueryCommands } from './commands/queryCommands';
import type { CommandDependencies } from './commands/types';
import { describeError, log } from './util/logger';
import { currentLocale, setLocale, t } from './util/i18n';

/**
 * Held so `deactivate` can stop the bridge gracefully.
 *
 * The alternative - registering a disposer and hoping it runs - is not reliable: VS Code gives an
 * extension a short window on shutdown, and closing pooled connections properly needs the process to
 * be asked rather than killed.
 */
let bridgeForShutdown: JdbcBridge | undefined;

/**
 * The analyzer process and its client, or nothing when the feature is off or has no binary.
 *
 * Module scope for the same reason as `bridgeForShutdown`: `deactivate` has to be able to stop it, and
 * VS Code gives an extension a short window on shutdown to do so.
 */
let analyzerForShutdown: { readonly process: AnalyzerProcess; readonly client: AnalyzerClient } | undefined;

/**
 * Tables whose columns were already pushed to the analyzer, per connection.
 *
 * Kept outside the analyzer process because that process can be replaced: a restart gets an empty
 * catalog, so the next analysis must push again. Cleared on analyzer start/stop and connection state
 * changes.
 */
const pushedAnalyzerTables = new Map<string, Set<string>>();

/** Watches the analyzer process so a crash/restart also forgets the pushed catalog. */
let analyzerCatalogReset: AnalyzerDisposable | undefined;

/**
 * Mirrors the analyzer's diagnostics into the Problems panel.
 *
 * Created during activation whether or not the analyzer is enabled, so the listeners exist by the time
 * the first keystroke arrives; it stays inert until `setAvailable(true)`.
 */
let analyzerDiagnostics: AnalyzerDiagnostics | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // Before anything else: every message below is written through the catalog, and the first ones are
  // emitted while the services are still being constructed.
  setLocale(vscode.env.language);
  log.info(t('Open DB Client activating ({0})', currentLocale()));

  const bridge = new JdbcBridge(context);
  bridgeForShutdown = bridge;

  const store = new ConnectionStore(context);
  const history = new QueryHistoryStore(context);
  const templates = await ConnectionTemplates.load(context);

  await Promise.all([store.load(), history.load()]);

  const connections = new ConnectionService(bridge, store);
  const metadata = new MetadataService(bridge);
  const drivers = new DriverManager(context, bridge);
  const exportService = new ExportService(bridge);
  const virtualDocuments = new VirtualDocumentProvider();
  // Read on every access rather than captured, so changing the setting applies to the next read
  // instead of needing a window reload. `0` means "until an explicit refresh".
  const cacheTtlMs = (): number =>
    Math.max(
      0,
      vscode.workspace.getConfiguration().get<number>(Config.metadataCacheMinutes, 5),
    ) * 60_000;
  const tree = new DatabaseTreeProvider(store, connections, metadata, cacheTtlMs);
  const historyTree = new HistoryTreeProvider(history);
  const binding = new SqlEditorBinding(store);
  const health = new HealthMonitor(bridge, virtualDocuments, connections);
  const metadataCache = new MetadataCache(metadata, connections, { ttlMs: cacheTtlMs, logger: log });
  const completion = new SqlCompletionProvider(metadataCache, binding, connections);
  const codeLens = new SqlCodeLensProvider();
  const variables = new VariableService(context);
  const variablesView = new VariablesView(context.extensionUri, variables);
  const lineageView = new LineageView(context.extensionUri, virtualDocuments);

  // Completion is instant once the table list is cached, so it is fetched in the background as soon
  // as a connection comes up. On a database with thousands of tables that prefetch is slow enough to
  // be worth letting the user turn off, which is what the setting exists for.
  const prefetchSettings = vscode.workspace.getConfiguration();
  const onConnectionStateChanged = connections.onDidChangeState((profileId) => {
    if (connections.isConnected(profileId)) {
      if (prefetchSettings.get<boolean>(Config.intellisensePrefetchTables, true)) {
        void metadataCache.ensureTables(profileId);
      }
    } else {
      // A closed connection's schema may differ when it comes back, so nothing about it is retained.
      metadataCache.invalidate(profileId);
    }
  });

  /**
   * The statement gate the result panel consults before copying write-back SQL.
   *
   * A stable object whose `available` is read at call time, so switching the analyzer on or off takes
   * effect on the next copy rather than needing a reload. `validate` throws only when there is nothing
   * to forward to, and the gate in `src/sql/validateWriteback.ts` treats every failure as "no opinion"
   * and lets the copy through.
   */
  const analyzerGate: WritebackGate = {
    get available(): boolean {
      return analyzerForShutdown?.client.isReady === true;
    },
    validate: async (text, dialect) => {
      const runtime = analyzerForShutdown;
      if (!runtime) {
        throw new Error('The SQL analyzer is not running.');
      }
      return runtime.client.validate(text, dialect, { timeoutMs: WRITEBACK_TIMEOUT_MS });
    },
  };

  /**
   * Mirrors the analyzer's diagnostics into the Problems panel.
   *
   * The dialect is resolved the same way the write-back gate resolves it: the file's `-- @dialect`
   * directive first, then the product name of the connection it is bound to. No connection and no
   * directive means no diagnostics, which is the intended "do not guess" behaviour.
   */
  const diagnostics = new AnalyzerDiagnostics({
    analyze: async (text, dialect, signal, connectionId) => {
      const runtime = analyzerForShutdown;
      if (!runtime) {
        throw new Error('The SQL analyzer is not running.');
      }
      const first = await runtime.client.analyze(text, dialect, { signal, connectionId });
      if (!connectionId || first.requires.length === 0) {
        return first;
      }

      // The analyzer asked for physical tables. Read their columns (through the normal metadata
      // cache, so this is not a database round trip per keystroke), push them under the connection
      // id, then analyze once more with the same text hash. Its AST cache is reused; only the
      // catalog-dependent parts of the result change.
      const pushed = pushedAnalyzerTables.get(connectionId) ?? new Set<string>();
      pushedAnalyzerTables.set(connectionId, pushed);
      const missing = missingRequiredTables(first.requires, pushed);
      if (missing.length === 0) {
        return first;
      }
      const tables = [];
      for (const required of missing) {
        const columns = await metadataCache.columnsFor(
          connectionId,
          qualifiedRequiredTable(required),
          500,
        );
        if (columns.length === 0) {
          // A failed or empty read must not be pushed as "this table has no columns". The cache's
          // failure backoff keeps the next keystroke from repeating the metadata call.
          continue;
        }
        tables.push(catalogTableOf(required, columns));
        pushed.add(requiredTableKey(required));
      }
      if (tables.length === 0) {
        return first;
      }
      await runtime.client.upsertCatalog(connectionId, tables, { signal });
      return runtime.client.analyze(text, dialect, {
        signal,
        connectionId,
        textHash: first.textHash,
      });
    },
    connectionFor: (document) => binding.resolve(document)?.id,
    isReady: () =>
      analyzerForShutdown?.client.isReady === true && analyzerForShutdown.client.isInitialized,
    dialectFor: (document) => {
      const profile = binding.resolve(document);
      const product = profile
        ? connections.capabilities(profile.id)?.databaseProductName
        : undefined;
      return dialectForScript(document.getText(), product);
    },
    logger: analyzerLogger,
  });
  // The analyzer catalog is per connection. A connect/disconnect changes what those tables mean,
  // and a reconnect must not leave stale columns behind.
  context.subscriptions.push(
    connections.onDidChangeState((profileId) => {
      pushedAnalyzerTables.delete(profileId);
      const runtime = analyzerForShutdown;
      if (runtime?.client.isReady) {
        void runtime.client.clearCatalog(profileId).catch(() => undefined);
      }
    }),
  );
  analyzerDiagnostics = diagnostics;

  const dependencies: CommandDependencies = {
    context,
    extensionUri: context.extensionUri,
    bridge,
    store,
    connections,
    metadata,
    drivers,
    exportService,
    templates,
    history,
    metadataCache,
    variables,
    tree,
    binding,
    virtualDocuments,
    analyzer: analyzerGate,
  };

  // Created as a TreeView rather than through registerTreeDataProvider so the provider can put the
  // active name filter in the view's description. Without it a filtered tree is indistinguishable
  // from a database that simply has few objects.
  const connectionsView = vscode.window.createTreeView(VIEW_CONNECTIONS, {
    treeDataProvider: tree,
    showCollapseAll: true,
  });
  tree.attachView(connectionsView);

  /**
   * Keeps the variables view in step with the active script.
   *
   * Only the service is updated; the view is never opened or closed by the extension. It is a tab in
   * the bottom panel, so it costs nothing while unused - whereas the old panel opened itself beside
   * the editor whenever a script had a placeholder and closed itself again when one was deleted, which
   * is the behaviour that read as flickering.
   */
  const syncVariables = (document: vscode.TextDocument | undefined): void => {
    variables.track(document);
  };

  let variableTracking: ReturnType<typeof setTimeout> | undefined;

  context.subscriptions.push(
    bridge,
    store,
    history,
    connections,
    drivers,
    tree,
    historyTree,
    binding,
    health,
    completion,
    codeLens,
    variables,
    variablesView,
    lineageView,
    onConnectionStateChanged,
    virtualDocuments,
    virtualDocuments.register(),
    diagnostics,

    connectionsView,

    vscode.window.registerTreeDataProvider(VIEW_HISTORY, historyTree),
    vscode.window.registerWebviewViewProvider(VariablesView.viewType, variablesView),
    vscode.window.registerWebviewViewProvider(LineageView.viewType, lineageView),
    vscode.commands.registerCommand(Commands.listDrivers, () => listDrivers(dependencies)),
    vscode.commands.registerCommand(Commands.restartBridge, () => restartBridge(dependencies)),
    vscode.commands.registerCommand(Commands.showHealth, () => health.showReport()),
    vscode.commands.registerCommand(Commands.analyzerPing, () => pingAnalyzer()),
    vscode.commands.registerCommand(Commands.showLineage, () =>
      showSqlLineage({
        getRuntime: () => analyzerForShutdown,
        binding,
        connections,
        view: lineageView,
      }),
    ),
    vscode.commands.registerCommand(Commands.scanRepository, () =>
      scanSqlRepository({
        getRuntime: () => analyzerForShutdown,
        binding,
        connections,
        virtualDocuments,
        view: lineageView,
      }),
    ),
    vscode.commands.registerCommand(Commands.queryLineage, () =>
      querySqlImpact({
        getRuntime: () => analyzerForShutdown,
        binding,
        connections,
        virtualDocuments,
        view: lineageView,
      }),
    ),

    ...registerConnectionCommands(dependencies),
    ...registerQueryCommands(dependencies),

    // Registered once for the SQL language; the provider itself honours the enable setting.
    vscode.languages.registerCodeLensProvider({ language: 'sql' }, codeLens),
    registerSqlFormatProvider({
      getRuntime: () => analyzerForShutdown,
      binding,
      connections,
    }),

    vscode.window.onDidChangeActiveTextEditor((editor) => syncVariables(editor?.document)),
    vscode.workspace.onDidChangeTextDocument((event) => {
      // Typing a new placeholder should register it, but not on every keystroke: repainting the panel
      // mid-edit would fight the user for focus in the inputs.
      if (event.document !== vscode.window.activeTextEditor?.document) {
        return;
      }
      if (variableTracking !== undefined) {
        clearTimeout(variableTracking);
      }
      variableTracking = setTimeout(() => syncVariables(event.document), 400);
    }),
  );

  // A script may already be open when the extension activates.
  syncVariables(vscode.window.activeTextEditor?.document);

  // Drivers are loaded eagerly so the connection view can show its empty state correctly, and so a
  // missing Java installation is reported at startup rather than on the user's first query.
  await refreshDrivers(dependencies, { quiet: true });

  // Started, not awaited: a missing or slow analyzer must not delay activation, and its absence is a
  // logged state rather than something the user has to dismiss.
  void startAnalyzer(context).catch((error: unknown) => {
    log.warn(`Starting the SQL analyzer failed: ${describeError(error)}`);
  });

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration(Config.driverPaths) ||
        event.affectsConfiguration(Config.driverClassNames)
      ) {
        void refreshDrivers(dependencies, { quiet: false });
      }
      if (event.affectsConfiguration(Config.resultMaxCacheBytes)) {
        void applyBridgeConfiguration(dependencies);
      }
      if (event.affectsConfiguration(Config.codeLens)) {
        codeLens.refresh();
      }
      if (
        event.affectsConfiguration(Config.analyzerEnabled) ||
        event.affectsConfiguration(Config.analyzerPath)
      ) {
        // Restarted rather than merely re-read: the process either exists or it does not, and a path
        // change means the running one is the wrong binary.
        void restartAnalyzer(context).catch((error: unknown) => {
          log.warn(`Restarting the SQL analyzer failed: ${describeError(error)}`);
        });
      }
      if (
        event.affectsConfiguration(Config.metadataQueries) ||
        event.affectsConfiguration(Config.metadataTimeoutSeconds)
      ) {
        // The rules decide what the tree and the completion cache are given, so a change to them has to
        // reach both - otherwise the setting appears to do nothing until the window is reloaded.
        metadataCache.invalidate();
        tree.refresh();
      }
    }),

    vscode.commands.registerCommand(Commands.showVariables, () => {
      syncVariables(vscode.window.activeTextEditor?.document);
      void VariablesView.reveal();
    }),

    // The manual counterpart to the automatic tracking: a script whose placeholders never registered - or
    // a view opened before the tracking ran - can be asked to read them again.
    vscode.commands.registerCommand(Commands.refreshVariables, () => {
      syncVariables(vscode.window.activeTextEditor?.document);
      variablesView.rescan();
    }),

    // Result panels cannot survive the process that holds their rows.
    bridge.onDidChangeState((state) => {
      if (state === 'stopped' || state === 'failed') {
        ResultPanelBridgeHook.closePanels();
        void vscode.commands.executeCommand('setContext', ContextKeys.bridgeReady, false);
      } else if (state === 'ready') {
        void vscode.commands.executeCommand('setContext', ContextKeys.bridgeReady, true);
        void applyBridgeConfiguration(dependencies);
        // Every new JVM starts with an empty classpath, and a crash-restart happens without going
        // through the restart command. Reloading here is what keeps the next connect working; the
        // driver manager drops its list on 'starting' so nothing stale is reported in between.
        void refreshDrivers(dependencies, { quiet: true });
      }
    }),
  );

  log.info(t('Open DB Client activated'));
}

export async function deactivate(): Promise<void> {
  // Asked rather than killed, so the bridge closes pooled connections on the way out. A database that
  // sees connections vanish instead can hold server-side resources until it notices.
  await bridgeForShutdown?.stop();
  bridgeForShutdown = undefined;
  // The analyzer holds no state worth a graceful goodbye, but asking it to exit is what keeps a stray
  // process from outliving the window.
  await stopAnalyzer();
  analyzerDiagnostics?.dispose();
  analyzerDiagnostics = undefined;
}

// ---------------------------------------------------------------------------
// drivers
// ---------------------------------------------------------------------------

/**
 * Loads the driver classpath into the bridge.
 *
 * @param quiet when true, a missing Java installation is logged but not shown: this runs during
 *              activation, and a modal dialog on startup for a user who has not yet tried to connect
 *              would be intrusive. The guidance is shown the moment they attempt to connect.
 */
async function refreshDrivers(
  dependencies: CommandDependencies,
  options: { quiet: boolean },
): Promise<void> {
  try {
    await dependencies.drivers.register();
  } catch (error) {
    if (error instanceof JavaNotFoundError) {
      log.warn(error.guidance);
      if (!options.quiet) {
        void vscode.window.showErrorMessage(error.guidance, { modal: true });
      }
    } else {
      log.error(error, t('Registering JDBC drivers failed'));
      if (!options.quiet) {
        void vscode.window.showErrorMessage(t('Could not load JDBC drivers: {0}', describeError(error)));
      }
    }
  } finally {
    await setDriverContext(dependencies);
    dependencies.tree.refresh();
  }
}

async function listDrivers(dependencies: CommandDependencies): Promise<void> {
  const drivers = dependencies.drivers.list();
  const failures = dependencies.drivers.listFailures();

  const items = [
    ...drivers.map((driver) => ({
      label: `$(check) ${driver.displayName}`,
      description: driver.driverClassName,
      detail: driver.sourceJar ? t('From {0}', driver.sourceJar) : t('Loaded by explicit class name'),
    })),
    ...failures.map((failure) => ({
      label: `$(error) ${failure.driverClassName ?? failure.jar ?? t('unknown')}`,
      description: failure.driverClassName ?? '',
      detail: failure.message,
    })),
  ];

  if (items.length === 0) {
    const action = await vscode.window.showInformationMessage(
      t('No JDBC drivers are loaded. Add a driver jar to connect to a database.'),
      t('Add Driver Jar…'),
    );
    if (action === t('Add Driver Jar…')) {
      await dependencies.drivers.addJars();
      await setDriverContext(dependencies);
    }
    return;
  }

  await vscode.window.showQuickPick(items, {
    title: t('{0} driver(s) loaded', drivers.length),
    placeHolder:
      failures.length > 0
        ? t('{0} could not be loaded', failures.length)
        : t('All loaded successfully'),
  });
}

/**
 * Restarts the bridge.
 *
 * The only way to make a driver change fully take effect: a JVM cannot unload a class, so a jar that
 * has been replaced or removed keeps its old classes alive until the process is replaced.
 */
async function restartBridge(dependencies: CommandDependencies): Promise<void> {
  const confirmed = await vscode.window.showWarningMessage(
    t('Restart the JDBC bridge? Every open connection will be closed and results will be discarded.'),
    { modal: true },
    t('Restart'),
  );
  if (confirmed !== t('Restart')) {
    return;
  }

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: t('Restarting the JDBC bridge') },
    async () => {
      try {
        await dependencies.bridge.restart();
        await refreshDrivers(dependencies, { quiet: false });
        void vscode.window.showInformationMessage(t('The JDBC bridge has been restarted.'));
      } catch (error) {
        void vscode.window.showErrorMessage(
          t('Could not restart the bridge: {0}', describeError(error)),
        );
      }
    },
  );
}

/** Pushes settings the bridge needs to know about. */
async function applyBridgeConfiguration(dependencies: CommandDependencies): Promise<void> {
  const maxCacheBytes = vscode.workspace.getConfiguration().get<number>(Config.resultMaxCacheBytes, 0);
  if (!maxCacheBytes || maxCacheBytes <= 0) {
    return;
  }
  try {
    await dependencies.bridge.request(Methods.systemConfigure, { resultMaxCacheBytes: maxCacheBytes });
    log.debug(`Result cache budget set to ${maxCacheBytes} bytes`);
  } catch (error) {
    log.debug(`Could not apply the result cache budget: ${describeError(error)}`);
  }
}

/**
 * Bridges the analyzer's logging into the extension's output channel.
 *
 * The analyzer modules deliberately do not import `src/util/logger.ts`: that module touches `vscode`
 * at import time, and the analyzer's unit tests load those modules directly under plain Node.
 */
const analyzerLogger: AnalyzerLogger = {
  debug: (message) => log.debug(message),
  info: (message) => log.info(message),
  warn: (message) => log.warn(message),
  error: (message, error) => {
    if (error instanceof Error) {
      log.error(error, message);
    } else {
      log.error(error === undefined ? message : `${message}: ${describeError(error)}`);
    }
  },
};

/**
 * Starts the analyzer when the setting asks for it and a binary exists.
 *
 * Every failure ends in "no analyzer", never in a failed activation. The feature accelerates
 * diagnostics and guards the write-back copy, and both already have defined behaviour without it -
 * which is why the binary is optional, and why this is not awaited by `activate`.
 */
async function startAnalyzer(context: vscode.ExtensionContext): Promise<void> {
  if (analyzerForShutdown) {
    return;
  }
  const configuration = vscode.workspace.getConfiguration();
  if (!configuration.get<boolean>(Config.analyzerEnabled, false)) {
    log.debug('The SQL analyzer is turned off; diagnostics and write-back checks stay local');
    return;
  }

  const binaryPath = resolveAnalyzerBinary({
    configuredPath: configuration.get<string>(Config.analyzerPath, ''),
    extensionPath: context.extensionUri.fsPath,
  });
  if (!binaryPath) {
    log.info(
      t('The SQL analyzer is not installed, so offline diagnostics and write-back checks are off.'),
    );
    return;
  }

  const analyzerProcess = new AnalyzerProcess({ binaryPath, logger: analyzerLogger });
  const client = new AnalyzerClient({ process: analyzerProcess, logger: analyzerLogger });
  pushedAnalyzerTables.clear();
  analyzerCatalogReset?.dispose();
  analyzerCatalogReset = analyzerProcess.onDidChangeState((state) => {
    if (state === 'failed' || state === 'stopped' || state === 'stopping') {
      // The process loses its in-memory catalog on a stop or crash; the next analysis must push
      // the required tables again.
      pushedAnalyzerTables.clear();
    }
  });
  analyzerForShutdown = { process: analyzerProcess, client };

  try {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
    const handshake = await client.initialize(workspaceRoot);
    log.info(
      t(
        'The SQL analyzer is ready ({0}, dialects: {1})',
        handshake.version,
        handshake.dialects.join(', '),
      ),
    );
    // Only now: diagnostics need a handshake, and a process that is merely spawned may still be
    // speaking a different protocol.
    analyzerDiagnostics?.setAvailable(true);
  } catch (error) {
    // Kept running: a failed handshake is often a stale binary that the supervisor will restart, and
    // every consumer fails open in the meantime.
    log.warn(t('The SQL analyzer did not complete its handshake: {0}', describeError(error)));
  }
}

/** Stops the analyzer, if one was started, and forgets it. */
async function stopAnalyzer(): Promise<void> {
  const runtime = analyzerForShutdown;
  analyzerForShutdown = undefined;
  pushedAnalyzerTables.clear();
  analyzerCatalogReset?.dispose();
  analyzerCatalogReset = undefined;
  // Cleared before the process goes: a red dot from an analyzer that is no longer there is one the
  // user has no way to dismiss.
  analyzerDiagnostics?.setAvailable(false);
  if (!runtime) {
    return;
  }
  runtime.client.dispose();
  await runtime.process.stop();
  runtime.process.dispose();
}

async function restartAnalyzer(context: vscode.ExtensionContext): Promise<void> {
  await stopAnalyzer();
  await startAnalyzer(context);
}

/**
 * Answers the analyzer ping command.
 *
 * The only user-facing way to find out whether the sidecar works: without it, a wrong path or a
 * version mismatch shows up as "diagnostics do nothing", which is indistinguishable from a database
 * this build cannot analyse.
 */
async function pingAnalyzer(): Promise<void> {
  const runtime = analyzerForShutdown;
  if (!runtime) {
    void vscode.window.showInformationMessage(
      t(
        'The SQL analyzer is not running. Turn on "{0}" and make sure the sql-analyzer binary is installed.',
        Config.analyzerEnabled,
      ),
    );
    return;
  }
  try {
    const info = await runtime.client.info();
    void vscode.window.showInformationMessage(
      t(
        'The SQL analyzer answered: version {0}, protocol {1}, dialects {2}.',
        info.version,
        info.protocolVersion,
        info.dialects.join(', '),
      ),
    );
  } catch (error) {
    void vscode.window.showErrorMessage(
      t('The SQL analyzer did not answer: {0}', describeError(error)),
    );
  }
}

/**
 * Indirection that keeps `extension.ts` from importing the webview layer directly.
 *
 * The result panel imports VS Code webview APIs, and pulling that in at activation time for a
 * function that is only called on bridge failure is unnecessary; the dynamic import also keeps the
 * dependency one-directional.
 */
const ResultPanelBridgeHook = {
  closePanels(): void {
    void import('./features/result-writeback/ResultPanel')
      .then((module) => module.ResultPanel.closeAll())
      .catch((error: unknown) => log.debug(`Closing result panels failed: ${describeError(error)}`));
  },
};
