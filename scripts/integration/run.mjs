#!/usr/bin/env node
/**
 * Runs the extension's functional test suite inside VSCodium.
 *
 * The suite is not a unit test: it launches a real VSCodium window with this checkout loaded as a
 * development extension, points it at a seeded profile and a real SQLite database, and drives the
 * public commands. That is the only way to cover the parts that unit tests cannot reach - command
 * registration, the SQL-file binding, the bridge process actually starting, the result webview and
 * the generated virtual documents.
 *
 * Prerequisites:
 *   - `out/extension.js` and `resources/bridge.jar` built (npm run compile && npm run bridge:compile)
 *   - a VSCodium installation (VSCODIUM env var, or the default install location)
 *   - the SQLite JDBC driver in `.tools/drivers`? No - pass a directory with driver jars:
 *       node scripts/integration/run.mjs --drivers C:\path\to\driver-dir
 *
 * The profile, the database and the workspace live under `.build/integration`, which is ignored by
 * git, so a failed run can be inspected afterwards.
 */

import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';

const root = fileURLToPath(new URL('../..', import.meta.url));
const base = join(root, '.build', 'integration');
const userData = join(base, 'user-data');
const workspaceDir = join(base, 'ws');
const databasePath = join(base, 'itest.db');
/** H2 file database. SQLite has no column comments, so this is the fixture for comment completion. */
const h2DatabasePath = join(base, 'h2demo');
const storageDir = join(userData, 'User', 'globalStorage', 'open-dbclient.open-dbclient');
const driverDir = join(storageDir, 'drivers');

const defaultCodium =
  process.platform === 'win32'
    ? 'D:\\VSCodium\\VSCodium.exe'
    : process.platform === 'darwin'
      ? '/Applications/VSCodium.app/Contents/MacOS/Electron'
      : '/usr/share/codium/codium';
const codium = process.env.VSCODIUM ?? defaultCodium;

const driverArgument = process.argv.indexOf('--drivers');
const driverSource =
  driverArgument >= 0 ? process.argv[driverArgument + 1] : process.env.OPEN_DBCLIENT_DRIVER_DIR;

/**
 * The extension directory to load.
 *
 * Defaults to this checkout. Pointing it at the unzipped contents of the built VSIX runs the same
 * checks against exactly what a user installs, which is the only way to catch a `.vscodeignore` that
 * excluded something the extension needs at runtime.
 */
const extensionArgument = process.argv.indexOf('--extension');
const extensionPath =
  extensionArgument >= 0 ? resolve(process.argv[extensionArgument + 1]) : root;

/**
 * Runs the suite against an extension installed into VSCodium rather than a directory.
 *
 * `--installed` skips `--extensionDevelopmentPath`, so the window resolves the extension from the
 * extension folder exactly as a user's window does. The folder is the temporary one populated by
 * `codium --install-extension`.
 */
const installed = process.argv.includes('--installed');
const extensionsDir = installed ? join(root, '.build', 'codium-ext') : join(base, 'extensions');

/**
 * Screenshot mode.
 *
 * A separate process attaches to VSCodium through the DevTools protocol and captures the window
 * whenever the suite asks for a named shot. The suite blocks on the PNG appearing, so every image is
 * of the state its step is about rather than of whatever happened next.
 */
const screenshots = process.argv.includes('--screenshots');
const shotsDir = join(base, 'shots');
const debugPort = '9333';

/**
 * The JVM the extension will spawn.
 *
 * VSCodium is launched with an explicit environment: inheriting nothing means the bridge cannot find
 * a JDK and the run fails with the extension's own "no suitable Java" message, which looks like a
 * product bug. The portable JDK this repository's checks use is the fallback.
 */
const javaHome =
  process.env.JAVA_HOME ??
  (existsSync('C:\\Repos\\.tools\\jdk17\\jdk-17.0.21.1+2')
    ? 'C:\\Repos\\.tools\\jdk17\\jdk-17.0.21.1+2'
    : undefined);

function fail(message) {
  console.error(`\n[integration] ${message}\n`);
  process.exit(1);
}

function assertBuilt() {
  if (!existsSync(codium)) {
    fail(`VSCodium was not found at ${codium}. Set VSCODIUM to the executable.`);
  }
  if (!existsSync(join(extensionPath, 'out', 'extension.js'))) {
    fail(`${join(extensionPath, 'out', 'extension.js')} is missing. Package or compile first.`);
  }
  if (!existsSync(join(extensionPath, 'resources', 'bridge.jar'))) {
    fail(`${join(extensionPath, 'resources', 'bridge.jar')} is missing.`);
  }
  if (!driverSource || !existsSync(driverSource)) {
    fail('Pass --drivers <directory containing sqlite-jdbc.jar and slf4j-api.jar>.');
  }
  const javaBinary = join(javaHome ?? '', 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  if (!javaHome || !existsSync(javaBinary)) {
    fail('No JDK found for the bridge. Set JAVA_HOME or install the portable JDK under .tools.');
  }
  const jars = readdirSync(driverSource).filter((name) => name.toLowerCase().endsWith('.jar'));
  if (jars.length === 0) {
    fail(`${driverSource} contains no .jar files.`);
  }
  return jars;
}

/** Creates the SQLite database the suite reads from. Deliberately shaped for the fixed bugs. */
async function createDatabase() {
  const { DatabaseSync } = await import('node:sqlite');
  rmSync(databasePath, { force: true });
  const db = new DatabaseSync(databasePath);

  // Long text and a blob: exactly what used to be truncated or replaced by a placeholder on export.
  db.exec(`
    CREATE TABLE items (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      blob_col BLOB,
      long_text TEXT
    );
    CREATE TABLE codes (
      a TEXT NOT NULL,
      b TEXT NOT NULL,
      note TEXT,
      PRIMARY KEY (a, b)
    );
    CREATE INDEX idx_codes_a ON codes (a);
  `);

  const longText = 'x'.repeat(70_000) + 'END-OF-LONG-TEXT';
  const blob = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff, 0x10, 0x20]);
  const insert = db.prepare('INSERT INTO items (id, name, blob_col, long_text) VALUES (?, ?, ?, ?)');
  insert.run(1, 'alpha', blob, longText);
  insert.run(2, 'beta', null, 'short');
  insert.run(3, 'gamma', Buffer.from('GIF89a'), null);
  db.prepare('INSERT INTO codes (a, b, note) VALUES (?, ?, ?)').run('one', 'two', 'first');
  db.close();
}

/**
 * Creates the H2 fixture whose columns carry comments.
 *
 * The JDBC bridge reads `REMARKS` from `DatabaseMetaData.getColumns`, and SQLite reports none. H2
 * supports `COMMENT ON COLUMN` and returns those comments through JDBC, which is what the completion
 * hint is supposed to display.
 *
 * The schema is applied by a tiny Java initialiser compiled with `-encoding UTF-8` rather than by
 * `org.h2.tools.RunScript`: the comments are Chinese, and the tool has no charset switch, so the
 * script would be decoded with the platform charset and arrive as mojibake.
 *
 * Returns false when no H2 jar was supplied, so the suite can skip the section.
 */
function createH2Database() {
  const jar = readdirSync(driverSource).find((name) => /^h2-.*\.jar$/i.test(name));
  if (!jar) {
    return false;
  }
  for (const suffix of ['.mv.db', '.trace.db']) {
    rmSync(`${h2DatabasePath}${suffix}`, { force: true });
  }

  const jarPath = join(driverSource, jar);
  const sourceDir = join(base, 'h2-init');
  mkdirSync(sourceDir, { recursive: true });
  const source = join(sourceDir, 'InitH2.java');
  writeFileSync(
    source,
    [
      'import java.sql.Connection;',
      'import java.sql.DriverManager;',
      'import java.sql.Statement;',
      '',
      'public final class InitH2 {',
      '    public static void main(String[] args) throws Exception {',
      '        try (Connection connection = DriverManager.getConnection(args[0], "sa", "");',
      '                Statement statement = connection.createStatement()) {',
      "            statement.execute(\"CREATE TABLE CUSTOMERS (CUSTOMER_ID BIGINT PRIMARY KEY, CUSTOMER_NAME VARCHAR(64) NOT NULL, CITY VARCHAR(32))\");",
      "            statement.execute(\"COMMENT ON TABLE CUSTOMERS IS '客户主表'\");",
      "            statement.execute(\"COMMENT ON COLUMN CUSTOMERS.CUSTOMER_ID IS '客户编号'\");",
      "            statement.execute(\"COMMENT ON COLUMN CUSTOMERS.CUSTOMER_NAME IS '客户名称'\");",
      "            statement.execute(\"COMMENT ON COLUMN CUSTOMERS.CITY IS '所在城市'\");",
      "            statement.execute(\"INSERT INTO CUSTOMERS VALUES (1, '张三', '上海'), (2, '李四', '北京')\");",
      '        }',
      '    }',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  const javaBinary = join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  const javacBinary = join(javaHome, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac');
  execFileSync(
    javacBinary,
    ['-encoding', 'UTF-8', '-cp', jarPath, '-d', sourceDir, source],
    { stdio: 'inherit' },
  );
  const url = `jdbc:h2:file:${h2DatabasePath.replace(/\\/g, '/')}`;
  execFileSync(javaBinary, ['-cp', `${jarPath}${delimiter}${sourceDir}`, 'InitH2', url], {
    stdio: 'inherit',
  });
  return true;
}

function prepareProfile(jars) {
  rmSync(base, { recursive: true, force: true });
  mkdirSync(driverDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(extensionsDir, { recursive: true });
  rmSync(shotsDir, { recursive: true, force: true });
  mkdirSync(shotsDir, { recursive: true });

  for (const jar of jars) {
    cpSync(join(driverSource, jar), join(driverDir, jar));
  }

  const url = `jdbc:sqlite:${databasePath.replace(/\\/g, '/')}`;
  const h2Url = `jdbc:h2:file:${h2DatabasePath.replace(/\\/g, '/')}`;
  const profiles = {
    version: 1,
    connections: [
      {
        id: 'itest',
        name: 'ITest SQLite',
        driverClassName: 'org.sqlite.JDBC',
        url,
        savePassword: false,
        poolSize: 1,
      },
      {
        id: 'h2',
        name: 'ITest H2',
        driverClassName: 'org.h2.Driver',
        url: h2Url,
        user: 'sa',
        savePassword: false,
        poolSize: 1,
      },
    ],
  };
  writeFileSync(join(storageDir, 'connections.json'), JSON.stringify(profiles, null, 2), 'utf8');

  // Debug-level bridge logs keep a failed run diagnosable from the Output channel.
  writeFileSync(
    join(userData, 'User', 'settings.json'),
    JSON.stringify(
      {
        'open-dbclient.logLevel': 'debug',
        // The comment-completion checks need the opt-in to be on; everything else is unaffected.
        'open-dbclient.intellisense.commentOnCompletion': true,
        // The seeded workspace sits inside a git checkout, and VSCodium's Git extension would put a
        // modal-looking "repository found" notification in every screenshot.
        'git.openRepositoryInParentFolders': 'never',
        'git.enabled': false,
      },
      null,
      2,
    ),
    'utf8',
  );

  writeFileSync(
    join(workspaceDir, 'test.sql'),
    [
      '-- @connection: ITest SQLite',
      '',
      'SELECT id, name, blob_col, long_text FROM items ORDER BY id;',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(workspaceDir, 'h2.sql'),
    ['-- @connection: ITest H2', '', 'SELECT * FROM CUSTOMERS c;', ''].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(workspaceDir, 'notes.md'),
    '# Integration workspace\n\nSeeded by scripts/integration/run.mjs.\n',
    'utf8',
  );
}

async function main() {
  const jars = assertBuilt();
  let installedFolder;
  if (installed) {
    const folder = readdirSync(extensionsDir).find((name) => name.startsWith('open-dbclient.'));
    if (!folder || !existsSync(join(extensionsDir, folder, 'package.json'))) {
      fail(`No installed open-dbclient extension in ${extensionsDir}. Install the VSIX first.`);
    }
    installedFolder = join(extensionsDir, folder);
  }
  // The profile directory is recreated from scratch, so it has to exist before the database file is
  // written into it.
  prepareProfile(jars);
  await createDatabase();
  const hasH2 = createH2Database();

  console.log(`[integration] VSCodium: ${codium}`);
  console.log(`[integration] profile:  ${join(storageDir, 'connections.json')}`);
  console.log(`[integration] database: ${databasePath}`);
  console.log(`[integration] comment fixture (H2): ${hasH2 ? 'yes' : 'no (h2 jar not found)'}`);
  console.log(`[integration] drivers:  ${jars.join(', ')}`);

  let capture;
  if (screenshots) {
    capture = spawn(
      process.execPath,
      [join(root, 'scripts', 'integration', 'capture.mjs'), shotsDir, debugPort],
      { stdio: 'inherit' },
    );
    capture.on('error', (error) => {
      console.error(`[integration] screenshot service failed: ${error.message}`);
    });
  }

  const testsPath = join(root, 'scripts', 'integration', 'suite.cjs');
  const windowArgs = [
    `--user-data-dir=${userData}`,
    `--extensions-dir=${extensionsDir}`,
    ...(screenshots ? [`--remote-debugging-port=${debugPort}`] : []),
    workspaceDir,
  ];

  try {
    // The window is always started through @vscode/test-electron: VSCodium only runs
    // --extensionTestsPath for a development-host window, so an ordinary window cannot be driven
    // this way. In installed mode the development path is the folder the VSIX was installed into,
    // so the code under test is the packaged artifact rather than this checkout.
    await runTests({
      vscodeExecutablePath: codium,
      extensionDevelopmentPath: installed ? installedFolder : extensionPath,
      extensionTestsPath: testsPath,
      launchArgs: windowArgs,
      extensionTestsEnv: {
        DSH_INTEGRATION_BASE: base,
        DSH_INTEGRATION_SHOTS: screenshots ? shotsDir : '',
        DSH_INTEGRATION_H2: hasH2 ? '1' : '',
        JAVA_HOME: javaHome,
        PATH: `${join(javaHome, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
  } catch (error) {
    capture?.kill();
    console.error(`\n[integration] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    console.error(`[integration] artifacts kept in ${base}`);
    process.exit(1);
  }
  capture?.kill();

  if (screenshots) {
    const captured = readdirSync(shotsDir).filter((name) => name.endsWith('.png')).length;
    console.log(`[integration] screenshots: ${captured} in ${shotsDir}`);
  }
  console.log('[integration] all checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
