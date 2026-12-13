import * as vscode from 'vscode';

import { Config } from '../../constants';
import { Events, Methods } from '../../bridge/protocol';
import type { JdbcBridge } from '../../bridge/JdbcBridge';
import type { HealthSnapshot } from '../../bridge/protocol';
import { formatUptime } from '../../bridge/protocol';
import { describeError, log } from '../../util/logger';
import { t } from '../../util/i18n';
import type { ConnectionService } from '../../service/ConnectionService';
import type { VirtualDocumentProvider } from '../../util/VirtualDocuments';

/** Fraction of the heap in use above which the status bar starts warning. */
const HEAP_WARNING_PERCENT = 80;

/**
 * Health monitoring for the bridge process.
 *
 * The bridge pushes metrics on a schedule rather than being polled: the interval is then enforced by
 * the side that knows when a measurement was taken, and there is no round trip per sample. This class
 * subscribes once and does two things with what arrives - a status bar summary, and a report the user
 * can open when something looks wrong.
 *
 * On what is being measured: these figures describe the bridge and its JDBC layer, never the database.
 * Database-side counters such as buffer pool hit ratios live behind vendor-specific SQL, and reaching
 * them would mean writing exactly the dialect code this project is built to avoid. A user reading
 * "cache" here is looking at the bridge's spilled result cache.
 */
export class HealthMonitor implements vscode.Disposable {
  private readonly statusBar: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private subscription: vscode.Disposable | undefined;
  private latest: HealthSnapshot | undefined;
  private disposed = false;

  constructor(
    private readonly bridge: JdbcBridge,
    private readonly virtualDocuments: VirtualDocumentProvider,
    /**
     * Used to turn the ids the bridge reports into the names a user recognises.
     *
     * The bridge knows a connection only by the identifier the extension gave it, and an identifier is not
     * something anybody can act on: "Production" is, and the first question a report is opened to answer is
     * which connection was slow.
     */
    private readonly connections: ConnectionService,
  ) {
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
    this.statusBar.command = 'open-dbclient.showHealth';
    this.disposables.push(this.statusBar);

    this.disposables.push(
      this.bridge.onEvent((event) => {
        if (event.method === Events.healthMetrics) {
          this.latest = event.params as unknown as HealthSnapshot;
          this.updateStatusBar();
        }
      }),
      this.bridge.onDidChangeState((state) => {
        if (state === 'ready') {
          void this.start();
        } else if (state === 'stopped' || state === 'failed') {
          void this.stop();
        }
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration(Config.healthEnabled) ||
          event.affectsConfiguration(Config.healthRefreshInterval) ||
          event.affectsConfiguration(Config.healthShowStatusBar)
        ) {
          void this.start();
        }
      }),
    );

    void this.start();
    this.updateStatusBar();
  }

  /** Begins or stops the subscription to match the current settings. */
  async start(): Promise<void> {
    const configuration = vscode.workspace.getConfiguration();
    const enabled = configuration.get<boolean>(Config.healthEnabled, true);

    // Awaited, not fired and forgotten: the unsubscribe has to be applied before the subscribe, or the
    // bridge can receive them in the opposite order and the subscription the settings asked for is the one
    // that gets cancelled.
    await this.stop();

    if (!enabled) {
      return;
    }

    const intervalMillis = configuration.get<number>(Config.healthRefreshInterval, 2_000);
    try {
      // `requestIfReady`, because health is a convenience: a configuration change must not be the reason a
      // JVM is spawned, and a subscription cannot exist without one anyway. The bridge's own state change
      // to 'ready' calls start() again, which is when the subscription is made.
      await this.bridge.requestIfReady(Methods.healthSubscribe, { intervalMillis });
      log.debug(`Subscribed to health metrics every ${intervalMillis} ms`);
    } catch (error) {
      // Health is a convenience; failing to subscribe must not surface as an error dialog.
      log.debug(`Could not subscribe to health metrics: ${describeError(error)}`);
    }
  }

  /**
   * Stops the subscription and drops what was measured.
   *
   * `requestIfReady` rather than `request`: unsubscribing is a shutdown-shaped call, and `request` starts the
   * bridge first. That made "stop" able to bring a JVM up during deactivation, or right after the restart
   * policy had given up.
   */
  async stop(): Promise<void> {
    this.subscription?.dispose();
    this.subscription = undefined;
    this.latest = undefined;
    try {
      await this.bridge.requestIfReady(Methods.healthUnsubscribe);
    } catch {
      // The bridge may not be running; nothing to unsubscribe from in that case.
    }
    // The status bar kept the last sample after the process it described was gone; hiding it (which this
    // does once `latest` is cleared) is the difference between "unknown" and a stale number that looks live.
    this.updateStatusBar();
  }

  /**
   * Opens a report in an editor.
   *
   * The full snapshot is fetched every time rather than reusing the pushed one. The push is the small
   * payload, deliberately without the recent statements and the metadata timings - and those two sections
   * are exactly what a report is opened for when something was slow. Reusing the pushed sample produced a
   * report that answered every question except the one it was opened to answer. The pushed sample is still
   * the fallback, because a report of the wrong size beats no report.
   */
  async showReport(): Promise<void> {
    let snapshot: HealthSnapshot | undefined;
    let failure: unknown;
    try {
      snapshot = await this.bridge.request<HealthSnapshot>(Methods.healthSnapshot);
    } catch (error) {
      snapshot = this.latest;
      failure = error;
      log.debug(`Could not read a full health snapshot: ${describeError(error)}`);
    }

    if (!snapshot) {
      void vscode.window.showErrorMessage(
        t('Could not read bridge health: {0}', describeError(failure)),
      );
      return;
    }

    await this.virtualDocuments.show(
      'jdbc-bridge-health',
      'md',
      renderReport(snapshot, (id) => this.connectionLabel(id)),
    );
  }

  dispose(): void {
    // The stop runs detached, and its status-bar update happens after a round trip; the guard keeps it from
    // touching an item that has already been disposed.
    this.disposed = true;
    void this.stop();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }

  /**
   * The connection's name, or its id when the profile is gone.
   *
   * Falling back to the id rather than to a dash: the id is at least something to search the log for, and a
   * report that hides which connection a line was about is a report nobody can act on.
   */
  private connectionLabel(connectionId: string | undefined): string {
    if (!connectionId) {
      return '-';
    }
    return this.connections.displayNameOf(connectionId) ?? connectionId;
  }

  private updateStatusBar(): void {
    if (this.disposed) {
      return;
    }
    const show = vscode.workspace.getConfiguration().get<boolean>(Config.healthShowStatusBar, true);
    if (!show || !this.latest) {
      this.statusBar.hide();
      return;
    }

    const { memory, poolSummaries } = this.latest;
    // `connectionCount` is absent from the periodic push payload, which is deliberately smaller than a
    // full snapshot. Reading it straight through printed "undefined conn" in the status bar; the pool
    // summaries carried in every push answer the same question, so they are the fallback.
    const connectionCount = this.latest.connectionCount ?? poolSummaries?.length ?? 0;
    const heap = Math.round(memory.heapUsedPercent);
    const warn = heap >= HEAP_WARNING_PERCENT;

    const { queries } = this.latest;
    this.statusBar.text = `$(pulse) ${t('{0}% heap · {1} conn', heap, connectionCount)}`;
    if (queries.running > 0) {
      this.statusBar.text += t(' · {0} running', queries.running);
    }
    this.statusBar.color = warn
      ? new vscode.ThemeColor('statusBarItem.warningForeground')
      : undefined;
    this.statusBar.backgroundColor = warn
      ? new vscode.ThemeColor('statusBarItem.warningBackground')
      : undefined;
    this.statusBar.tooltip = new vscode.MarkdownString(renderTooltip(this.latest));
    this.statusBar.show();
  }
}

function renderTooltip(snapshot: HealthSnapshot): string {
  const { memory, garbageCollector, threads, cache, queries } = snapshot;
  return [
    t('**JDBC bridge** — up {0}', formatUptime(snapshot.uptimeMillis)),
    '',
    t(
      'Heap: {0} of {1} ({2}%)',
      formatBytes(memory.heapUsed),
      formatBytes(memory.heapMax),
      memory.heapUsedPercent.toFixed(1),
    ),
    t('Metaspace: {0}', formatBytes(memory.metaspaceUsed)),
    t(
      'GC: {0} run(s), {1}% of uptime',
      garbageCollector.collections,
      garbageCollector.collectionTimePercent.toFixed(1),
    ),
    t('Threads: {0} (peak {1})', threads.count, threads.peak),
    t('Result cache: {0} in {1} result(s)', formatBytes(cache.cachedBytes), cache.storedResults),
    t('Queries: {0} done, {1} failed', queries.completed, queries.failed),
    '',
    t('_Click for the full report._'),
  ].join('\n');
}

/**
 * Renders a Markdown report.
 *
 * Markdown rather than a bespoke webview because every action a user wants on a report - select,
 * search, copy, compare two of them - already works in an editor.
 */
function renderReport(snapshot: HealthSnapshot, label: (connectionId?: string) => string): string {
  const { memory, garbageCollector, threads, server, cache, queries, poolSummaries } = snapshot;
  const lines: string[] = [
    `# ${t('JDBC bridge health')}`,
    '',
    t('Captured {0} · up {1}', new Date(snapshot.timestamp).toLocaleString(), formatUptime(snapshot.uptimeMillis)),
    '',
    t('> These figures describe the bridge process and its JDBC layer only. Database-side counters'),
    t('> are not included, because reaching them would require vendor-specific SQL.'),
    '',
    `## ${t('Memory')}`,
    '',
    t('| Measure | Value |'),
    t('| --- | --- |'),
    `| ${t('Heap used')} | ${formatBytes(memory.heapUsed)} |`,
    `| ${t('Heap committed')} | ${formatBytes(memory.heapCommitted)} |`,
    `| ${t('Heap maximum')} | ${formatBytes(memory.heapMax)} |`,
    `| ${t('Heap used (%)')} | ${memory.heapUsedPercent.toFixed(1)}% |`,
    `| ${t('Non-heap used')} | ${formatBytes(memory.nonHeapUsed)} |`,
    `| ${t('Metaspace')} | ${formatBytes(memory.metaspaceUsed)} |`,
    '',
    `## ${t('Garbage collection')}`,
    '',
    t(
      'Collections: **{0}** · total time: **{1} ms** (**{2}%** of uptime)',
      garbageCollector.collections,
      garbageCollector.collectionTimeMillis,
      garbageCollector.collectionTimePercent.toFixed(1),
    ),
    '',
    t('| Collector | Collections | Time (ms) |'),
    t('| --- | ---: | ---: |'),
    ...garbageCollector.collectors.map(
      (collector) => `| ${collector.name} | ${collector.collections} | ${collector.collectionTimeMillis} |`,
    ),
    '',
    `## ${t('Threads')}`,
    '',
    t('Current **{0}** · peak **{1}** · daemon **{2}**', threads.count, threads.peak, threads.daemon),
    '',
    `## ${t('Protocol')}`,
    '',
    t(
      'Handled **{0}** · failed **{1}** · in flight **{2}** · handlers **{3}**',
      server.requestsHandled,
      server.requestFailures,
      server.activeRequests,
      server.handlers,
    ),
    '',
    `## ${t('Connections')}`,
    '',
  ];

  if (poolSummaries.length === 0) {
    lines.push(t('_No connections are open._'), '');
  } else {
    lines.push(
      t('| Connection | Active | Idle | Total | Max | Waiting | Timeouts | Avg wait (ms) |'),
      t('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'),
      ...poolSummaries.map(
        (pool) =>
          `| ${pool.connectionId} | ${pool.active} | ${pool.idle} | ${pool.total} | ${pool.maxSize} | ` +
          `${pool.waiting} | ${pool.borrowTimeouts} | ${pool.averageBorrowWaitMillis.toFixed(1)} |`,
      ),
      '',
    );
  }

  lines.push(
    `## ${t('Result cache')}`,
    '',
    t(
      '**{0}** result(s) holding **{1}** of a {2} budget.',
      cache.storedResults,
      formatBytes(cache.cachedBytes),
      formatBytes(cache.maxCacheBytes),
    ),
    t('Least-recently-used results are discarded when the budget is exceeded.'),
    '',
  );

  if (cache.results.length > 0) {
    lines.push(
      t('| Query | Connection | Rows | Size | Columns | Age | Idle |'),
      t('| --- | --- | ---: | ---: | ---: | ---: | ---: |'),
      ...cache.results.map(
        (result) =>
          `| ${result.queryId} | ${result.connectionId ?? '-'} | ${result.rows.toLocaleString()} | ` +
          `${formatBytes(result.bytes)} | ${result.columns} | ${formatUptime(Math.round(result.ageMillis / 1000))} | ` +
          `${formatUptime(Math.round(result.idleMillis / 1000))} |`,
      ),
      '',
    );
  }

  lines.push(
    `## ${t('Queries')}`,
    '',
    t(
      'Running **{0}** · completed **{1}** · failed **{2}** · cancelled **{3}**',
      queries.running,
      queries.completed,
      queries.failed,
      queries.cancelled,
    ),
    '',
    t('Average duration **{0} ms** · slowest **{1} ms**', queries.averageMillis, queries.slowestMillis),
    '',
  );

  if (queries.slowestQuery) {
    lines.push(t('Slowest statement:'), '', '```sql', queries.slowestQuery, '```', '');
  }

  const recentStatements = snapshot.recentStatements ?? [];
  if (recentStatements.length > 0) {
    lines.push(
      `## ${t('Recent statements')}`,
      '',
      t('| Time | Connection | Result | Duration | Rows | Statement |'),
      t('| --- | --- | --- | ---: | ---: | --- |'),
      ...recentStatements.map(
        (entry) =>
          `| ${new Date(entry.timestamp).toLocaleTimeString()} | ${label(entry.connectionId)} | ` +
          `${entry.succeeded ? t('ok') : t('failed')} | ${entry.elapsedMillis} ms | ` +
          `${entry.rows >= 0 ? entry.rows.toLocaleString() : '-'} | ${tableCell(entry.sql)} |`,
      ),
      '',
    );
  }

  const metadata = snapshot.metadata;
  if (metadata && metadata.calls.length > 0) {
    // Its own section rather than a note under the queries, because it is the answer when the queries look
    // fine and the screen was still slow: the statement took milliseconds and the reads around it did not.
    lines.push(
      `## ${t('Metadata calls')}`,
      '',
      t(
        'Reading a table list, the columns of a table or a DDL statement goes through `DatabaseMetaData`. On some drivers those are large catalog queries, so the statement can finish in milliseconds while the reads around it take minutes. Listed by total time.',
      ),
      '',
      t('| Call | Count | Total | Average | Failures |'),
      t('| --- | ---: | ---: | ---: | ---: |'),
      ...metadata.calls.map(
        (entry) =>
          `| ${entry.call} | ${entry.count.toLocaleString()} | ${entry.millis.toLocaleString()} ms | ` +
          `${entry.averageMillis.toLocaleString()} ms | ${entry.failures.toLocaleString()} |`,
      ),
      '',
    );

    if (metadata.slowest.length > 0) {
      // The individual reads, because "columns is slow" is only actionable once it says which table.
      lines.push(
        t('Slowest reads:'),
        '',
        t('| Duration | Connection | Result | Call | Subject |'),
        t('| ---: | --- | --- | --- | --- |'),
        ...metadata.slowest.map(
          (entry) =>
            `| ${entry.millis.toLocaleString()} ms | ${label(entry.connectionId)} | ` +
            `${entry.succeeded ? t('ok') : t('failed')} | ${entry.call} | ${tableCell(entry.subject) || '-'} |`,
        ),
        '',
      );
    }
  }

  return lines.join('\n');
}

/**
 * Makes a statement safe to place in a Markdown table cell.
 *
 * A pipe inside a table cell ends the cell, and SQL contains pipes more often than one would like (`||`
 * for concatenation, `|` for bitwise or). The backslash escape is part of Markdown's table syntax, so
 * this is the difference between a readable row and a mangled table.
 */
function tableCell(value: string): string {
  return value.replace(/\|/g, '\\|');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
