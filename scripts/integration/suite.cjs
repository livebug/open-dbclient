/**
 * Functional checks that run inside a real VSCodium window.
 *
 * Loaded by `@vscode/test-electron` as `extensionTestsPath`; the module's `run` is awaited by the
 * test runner. Everything here goes through the same entry points a user does - the contributed
 * commands - rather than calling extension internals, because the point is to prove the wiring, not
 * the functions the unit tests already cover.
 *
 * A failure throws: the runner then exits non-zero and `run.mjs` reports it.
 */

'use strict';

const assert = require('node:assert');
const vscode = require('vscode');

const STEP_TIMEOUT_MS = 90_000;

function log(message) {
  console.log(`[integration] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Rejects instead of hanging when a command is stuck behind a dialog. */
function withTimeout(promise, label, ms = STEP_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function waitFor(label, probe, ms = STEP_TIMEOUT_MS) {
  const startedAt = Date.now();
  let lastError;
  while (Date.now() - startedAt < ms) {
    try {
      const value = await probe();
      if (value) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(150);
  }
  throw new Error(
    `timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`,
  );
}

function openTabs() {
  return vscode.window.tabGroups.all.flatMap((group) => group.tabs);
}

let lastTabLogAt = 0;

/** Dumps the open tabs while waiting, at most once every few seconds. */
function logTabsWhileWaiting() {
  if (Date.now() - lastTabLogAt < 5000) {
    return;
  }
  lastTabLogAt = Date.now();
  log(
    `tabs: ${JSON.stringify(
      openTabs().map((tab) => ({
        label: tab.label,
        input: tab.input ? tab.input.constructor?.name : null,
        viewType: tab.input?.viewType,
      })),
    )}`,
  );
}

function virtualDocument(needle) {
  return vscode.workspace.textDocuments.find(
    (document) =>
      document.uri.scheme === 'open-dbclient' && document.getText().includes(needle),
  );
}

function check(condition, message) {
  assert.ok(condition, message);
  log(`ok - ${message}`);
}

exports.run = async function run() {
  const extension = vscode.extensions.getExtension('open-dbclient.open-dbclient');
  check(Boolean(extension), 'the extension is installed in the test window');

  await withTimeout(Promise.resolve(extension.activate()), 'extension activation');

  // 1. Every command the manifest contributes must have a handler. A missing one is invisible in
  //    unit tests and shows up only as a dead menu entry.
  const declared = extension.packageJSON.contributes.commands.map((entry) => entry.command);
  const available = new Set(await vscode.commands.getCommands(true));
  const missing = declared.filter((command) => !available.has(command));
  assert.deepStrictEqual(missing, [], `commands without a handler: ${missing.join(', ')}`);
  check(true, `${declared.length} contributed commands are registered`);

  // 2. A SQL file with the connection directive must run through the real bridge and open a result
  //    webview. This covers activation, the directive binding, connect, query.execute and the panel.
  const folder = vscode.workspace.workspaceFolders?.[0];
  check(Boolean(folder), 'the integration workspace is open');
  const sqlDocument = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(folder.uri, 'test.sql'),
  );
  await vscode.window.showTextDocument(sqlDocument);
  check(sqlDocument.languageId === 'sql', 'test.sql opens as SQL');

  // Give the binding a tick to observe the active editor before the command reads it.
  await sleep(600);
  await withTimeout(
    vscode.commands.executeCommand('open-dbclient.runQuery'),
    'open-dbclient.runQuery',
  );

  const resultTab = await waitFor('the result webview', () => {
    const tabs = openTabs();
    const found = tabs.find(
      (tab) =>
        (tab.input && tab.input.viewType === 'open-dbclient.result') ||
        (vscode.TabInputWebview && tab.input instanceof vscode.TabInputWebview),
    );
    if (!found) {
      logTabsWhileWaiting();
    }
    return found;
  });
  check(
    resultTab.label.includes('ITest SQLite'),
    `the result panel is titled for the connection (${resultTab.label})`,
  );

  // 3. DDL generation goes bridge -> metadata -> generated document. The composite primary key must
  //    be part of the table definition and must not be emitted again as a separate unique index.
  const codesNode = {
    kind: 'table',
    connectionId: 'itest',
    catalog: undefined,
    schema: undefined,
    table: { name: 'codes', type: 'TABLE' },
  };
  await withTimeout(
    vscode.commands.executeCommand('open-dbclient.generateDdl', codesNode),
    'open-dbclient.generateDdl',
  );
  const ddlDocument = await waitFor('the generated DDL document', () =>
    virtualDocument('CREATE TABLE'),
  );
  const ddl = ddlDocument.getText();
  check(/PRIMARY KEY/i.test(ddl), 'the DDL contains the primary key');
  check(
    /CREATE\s+INDEX/i.test(ddl),
    'the DDL keeps the ordinary index',
  );
  check(
    !/CREATE\s+UNIQUE\s+INDEX\s+["'`\[]?sqlite_autoindex/i.test(ddl),
    'the DDL does not re-create the primary-key index',
  );

  // 4. The columns listing is the other read-only virtual document, and it uses the same metadata
  //    path with a table name that came from a tree node.
  const itemsNode = {
    kind: 'table',
    connectionId: 'itest',
    catalog: undefined,
    schema: undefined,
    table: { name: 'items', type: 'TABLE' },
  };
  await withTimeout(
    vscode.commands.executeCommand('open-dbclient.viewColumns', itemsNode),
    'open-dbclient.viewColumns',
  );
  const columnsDocument = await waitFor('the columns document', () =>
    vscode.workspace.textDocuments.find(
      (document) =>
        document.uri.scheme === 'open-dbclient' && document.getText().includes('blob_col'),
    ),
  );
  const columns = columnsDocument.getText();
  check(/long_text/.test(columns), 'the columns listing includes every column');
  check(/PK/.test(columns), 'the columns listing marks the primary key');

  // 5. Health is the only feature that reads process-wide bridge state; it proves the JVM is alive
  //    and that the virtual document provider is registered for markdown as well.
  await withTimeout(
    vscode.commands.executeCommand('open-dbclient.showHealth'),
    'open-dbclient.showHealth',
  );
  const healthDocument = await waitFor('the health report', () =>
    vscode.workspace.textDocuments.find(
      (document) =>
        document.uri.scheme === 'open-dbclient' &&
        /jdbc|bridge|connection/i.test(document.getText()),
    ),
  );
  check(/heap|memory|connection/i.test(healthDocument.getText()), 'the health report has content');

  // 6. New Query must open an untitled SQL document without prompting: there is exactly one saved
  //    profile, so the picker is skipped and the directive is written for the user.
  await withTimeout(
    vscode.commands.executeCommand('open-dbclient.openQuery'),
    'open-dbclient.openQuery',
  );
  const untitled = vscode.window.activeTextEditor?.document;
  check(
    Boolean(untitled) && untitled.languageId === 'sql' && /@connection/.test(untitled.getText()),
    'New Query opens a SQL document bound to the saved connection',
  );

  log('all functional checks passed');
};

// The runner quits the window once `run` resolves; this is only a fallback for a hung shutdown.
exports.teardown = async function teardown() {
  try {
    await vscode.commands.executeCommand('workbench.action.quit');
  } catch {
    // Nothing to do: the process is closing anyway.
  }
};
