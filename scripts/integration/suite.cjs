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
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

const STEP_TIMEOUT_MS = 90_000;
const shotsDir = process.env.DSH_INTEGRATION_SHOTS || '';
let shotSequence = 0;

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

/**
 * Asks the external capture process for a screenshot of the current window state.
 *
 * The capture process watches this directory, so the file writes are the handshake: the shot exists
 * exactly when the PNG appears. A missing screenshot service (running without --screenshots) makes
 * this a no-op, which keeps the plain functional run working everywhere.
 */
async function shot(name) {
  if (!shotsDir) {
    return;
  }
  const sequence = String(++shotSequence).padStart(2, '0');
  const base = `${sequence}-${name}`;
  fs.writeFileSync(path.join(shotsDir, `${base}.request`), '');
  await waitFor(`screenshot ${base}`, () => fs.existsSync(path.join(shotsDir, `${base}.png`)), 20_000);
  log(`captured ${base}.png`);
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
  await sleep(300);
  await shot('sql-file');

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
  await sleep(500);
  await shot('result-grid');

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
  await sleep(300);
  await shot('ddl');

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
  await sleep(300);
  await shot('columns');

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
  await sleep(300);
  await shot('health');

  // 6. New Query must open an untitled SQL document without prompting. The connection is named
  //    explicitly because the profile list now holds two entries (SQLite and H2), and an unnamed
  //    invocation would open a picker that a test cannot answer.
  const connectionNode = {
    kind: 'connection',
    connectionId: 'itest',
    connected: true,
    hasError: false,
    profile: {
      id: 'itest',
      name: 'ITest SQLite',
      driverClassName: 'org.sqlite.JDBC',
      url: '',
      savePassword: false,
    },
  };
  await withTimeout(
    vscode.commands.executeCommand('open-dbclient.openQuery', connectionNode),
    'open-dbclient.openQuery',
  );
  const untitled = vscode.window.activeTextEditor?.document;
  check(
    Boolean(untitled) && untitled.languageId === 'sql' && /@connection/.test(untitled.getText()),
    'New Query opens a SQL document bound to the saved connection',
  );
  await sleep(300);
  await shot('new-query');

  // 7. Completion is computed in-process and needs the metadata cache, so a suggestion list holding
  //    the fixture's tables proves the prefetch and the provider agree on a real connection.
  const queryEditor = vscode.window.activeTextEditor;
  check(Boolean(queryEditor), 'the new query editor is active');
  const endOfQuery = queryEditor.document.positionAt(queryEditor.document.getText().length);
  queryEditor.selection = new vscode.Selection(endOfQuery, endOfQuery);
  await queryEditor.edit((builder) => builder.insert(endOfQuery, 'SELECT * FROM it'));
  await sleep(400);
  await vscode.commands.executeCommand('editor.action.triggerSuggest');
  await sleep(1200);
  await shot('completion');
  await vscode.commands.executeCommand('hideSuggestWidget');

  // 8. The variables panel lists the ${...} placeholders of the active script, with one input each.
  const endOfScript = queryEditor.document.positionAt(queryEditor.document.getText().length);
  queryEditor.selection = new vscode.Selection(endOfScript, endOfScript);
  await queryEditor.edit((builder) => builder.insert(endOfScript, '\n-- ${WHO}\n'));
  await vscode.commands.executeCommand('open-dbclient.showVariables');
  await sleep(900);
  await shot('variables');

  // 9. The tree is the primary navigation surface: open its container so the seeded connection and
  //    the history of the query that just ran are both on screen.
  await vscode.commands.executeCommand('open-dbclient.refreshAll');
  await sleep(600);
  await vscode.commands.executeCommand('notifications.clearAll');
  await vscode.commands.executeCommand('workbench.view.extension.open-dbclient');
  await sleep(900);
  await shot('connections-tree');

  // 10. Column completion with database comments. H2 carries COMMENT ON COLUMN into JDBC REMARKS,
  //     which SQLite cannot, so this is the fixture that proves the hint carries table + column +
  //     comment, and that the opt-in appends the comment on accept.
  if (process.env.DSH_INTEGRATION_H2 === '1') {
    const h2Document = await vscode.workspace.openTextDocument(
      vscode.Uri.joinPath(folder.uri, 'h2.sql'),
    );
    await vscode.window.showTextDocument(h2Document);
    await sleep(600);
    await withTimeout(
      vscode.commands.executeCommand('open-dbclient.runQuery'),
      'a query on the H2 connection',
    );
    await vscode.window.showTextDocument(h2Document);
    const h2Editor = vscode.window.activeTextEditor;
    check(Boolean(h2Editor), 'the H2 script is the active editor');

    const h2End = h2Document.positionAt(h2Document.getText().length);
    h2Editor.selection = new vscode.Selection(h2End, h2End);
    await h2Editor.edit((builder) =>
      builder.insert(h2End, '\nSELECT * FROM CUSTOMERS c WHERE c.CUSTOMER_ID'),
    );
    await sleep(300);

    const position = h2Document.positionAt(h2Document.getText().length);
    const completion = await vscode.commands.executeCommand(
      'vscode.executeCompletionItemProvider',
      h2Document.uri,
      position,
    );
    const items = completion?.items ?? [];
    const idItem = items.find(
      (item) => (typeof item.label === 'string' ? item.label : item.label.label) === 'CUSTOMER_ID',
    );
    check(Boolean(idItem), 'the H2 fixture offers CUSTOMER_ID');
    check(/CUSTOMERS/.test(String(idItem.detail ?? '')), 'the hint names the table');
    const documentation =
      typeof idItem.documentation === 'string' ? idItem.documentation : idItem.documentation?.value;
    check(/客户编号/.test(documentation ?? ''), 'the hint documentation carries the column comment');
    const labelDescription =
      typeof idItem.label === 'object' ? idItem.label.description : undefined;
    check(/客户编号/.test(labelDescription ?? ''), 'the comment is visible next to the label');
    check(
      idItem.command?.command === 'open-dbclient.insertCompletionComment',
      'accepting the suggestion is wired to insert the comment',
    );

    await vscode.commands.executeCommand('editor.action.triggerSuggest');
    await sleep(900);
    await shot('completion-comments');
    await vscode.commands.executeCommand('hideSuggestWidget');
    await sleep(200);

    const before = h2Document.getText();
    await vscode.commands.executeCommand(
      'open-dbclient.insertCompletionComment',
      '客户编号',
    );
    check(
      h2Document.getText().includes('/* 客户编号 */') && h2Document.getText() !== before,
      'the comment command appends /* 客户编号 */',
    );
  }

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
