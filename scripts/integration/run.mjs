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

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';

const root = fileURLToPath(new URL('../..', import.meta.url));
const base = join(root, '.build', 'integration');
const userData = join(base, 'user-data');
const workspaceDir = join(base, 'ws');
const databasePath = join(base, 'itest.db');
const storageDir = join(userData, 'User', 'globalStorage', 'open-dbclient.open-dbclient');
const driverDir = join(storageDir, 'drivers');

const defaultCodium = 'D:\\VSCodium\\VSCodium.exe';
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

function prepareProfile(jars) {
  rmSync(base, { recursive: true, force: true });
  mkdirSync(driverDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(extensionsDir, { recursive: true });

  for (const jar of jars) {
    cpSync(join(driverSource, jar), join(driverDir, jar));
  }

  const url = `jdbc:sqlite:${databasePath.replace(/\\/g, '/')}`;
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
    ],
  };
  writeFileSync(join(storageDir, 'connections.json'), JSON.stringify(profiles, null, 2), 'utf8');

  // Debug-level bridge logs keep a failed run diagnosable from the Output channel.
  writeFileSync(
    join(userData, 'User', 'settings.json'),
    JSON.stringify({ 'open-dbclient.logLevel': 'debug' }, null, 2),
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

  console.log(`[integration] VSCodium: ${codium}`);
  console.log(`[integration] profile:  ${join(storageDir, 'connections.json')}`);
  console.log(`[integration] database: ${databasePath}`);
  console.log(`[integration] drivers:  ${jars.join(', ')}`);

  try {
    const options = {
      vscodeExecutablePath: codium,
      extensionTestsPath: join(root, 'scripts', 'integration', 'suite.cjs'),
      launchArgs: [
        `--user-data-dir=${userData}`,
        `--extensions-dir=${extensionsDir}`,
        workspaceDir,
      ],
      extensionTestsEnv: {
        DSH_INTEGRATION_BASE: base,
        JAVA_HOME: javaHome,
        PATH: `${join(javaHome, 'bin')};${process.env.PATH ?? ''}`,
      },
    };
    // `@vscode/test-electron` always emits `--extensionDevelopmentPath`, so in installed mode it is
    // pointed at the folder VSCodium installed the VSIX into rather than at this checkout.
    options.extensionDevelopmentPath = installed ? installedFolder : extensionPath;
    await runTests(options);
  } catch (error) {
    console.error(`\n[integration] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    console.error(`[integration] artifacts kept in ${base}`);
    process.exit(1);
  }

  console.log('[integration] all checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
