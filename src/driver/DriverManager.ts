import { createHash } from 'node:crypto';
import { copyFile, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import * as vscode from 'vscode';

import { Config } from '../constants';
import { Methods } from '../bridge/protocol';
import type { DriverFailure, DriverInfo, DriverRegistrationResult } from '../bridge/protocol';
import type { JdbcBridge } from '../bridge/JdbcBridge';
import { t } from '../util/i18n';
import { describeError, log } from '../util/logger';
import { parseMavenSha1 } from './checksum';

/** Where Maven Central lives. Drivers are fetched from here on request. */
const MAVEN_CENTRAL = 'https://repo1.maven.org/maven2';

/** The host a download must still be coming from after redirects. */
const MAVEN_HOST = new URL(MAVEN_CENTRAL).hostname;

/**
 * How long one Maven Central download may take.
 *
 * `fetch` has no timeout of its own, so without this a stalled connection leaves the progress notification
 * spinning for the rest of the session with no way to cancel it.
 */
const DOWNLOAD_TIMEOUT_MS = 120_000;

/**
 * Largest jar accepted from Maven Central.
 *
 * A JDBC driver jar is a handful of MiB even with its shaded dependencies, so anything beyond this is not
 * the artifact that was asked for - most likely an error page served with a 200, or a redirect to
 * something that is not a jar. The ceiling is what keeps a wrong URL from being buffered into memory.
 */
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

/** Guard against scanning a directory that turns out to be a whole disk. */
const MAX_JARS = 200;

/**
 * Finds JDBC driver jars and hands them to the bridge.
 *
 * Drivers are entirely user-supplied: the extension ships none. That is not a limitation so much as
 * the only workable arrangement. Oracle, GaussDB's commercial edition and Transwarp Inceptor are all
 * licence-restricted or absent from public repositories, and pinning versions would mean users
 * could not move to a driver that fixes a bug. The extension therefore provides a folder, scans it,
 * and lets the bridge load whatever is there.
 */
export class DriverManager implements vscode.Disposable {
  private drivers: DriverInfo[] = [];
  private jarPaths: string[] = [];
  private failures: DriverFailure[] = [];
  private registration: Promise<DriverRegistrationResult> | undefined;
  private readonly subscriptions: vscode.Disposable[] = [];

  private readonly emitter = new vscode.EventEmitter<void>();
  /** Fires after the loaded driver set changes. */
  readonly onDidChange = this.emitter.event;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly bridge: JdbcBridge,
  ) {
    // A (re)started bridge JVM has an empty classpath, so what this object remembers about the old
    // process is no longer true. Forget it, and let the caller that needs a driver ask again - the
    // alternative is a connection that fails with "driver is not loaded" although the UI still lists it.
    this.subscriptions.push(
      this.bridge.onDidChangeState((state) => {
        if (state === 'starting' || state === 'stopped' || state === 'failed') {
          if (this.drivers.length > 0 || this.jarPaths.length > 0 || this.failures.length > 0) {
            this.drivers = [];
            this.jarPaths = [];
            this.failures = [];
            this.emitter.fire();
          }
        }
      }),
    );
  }

  /** The managed folder users drop jars into. */
  get driverFolder(): string {
    return join(this.context.globalStorageUri.fsPath, 'drivers');
  }

  list(): readonly DriverInfo[] {
    return this.drivers;
  }

  listJars(): readonly string[] {
    return this.jarPaths;
  }

  /** Jars that could not be turned into usable drivers, keyed for display. */
  listFailures(): readonly DriverFailure[] {
    return this.failures;
  }

  find(driverClassName: string): DriverInfo | undefined {
    return this.drivers.find((driver) => driver.driverClassName === driverClassName);
  }

  get hasDrivers(): boolean {
    return this.drivers.length > 0;
  }

  /**
   * Re-scans the driver folders and reloads drivers in the bridge.
   *
   * Concurrent callers share one run: several features activating at once would otherwise each
   * trigger a full rescan and classloader rebuild.
   */
  async register(): Promise<DriverRegistrationResult> {
    this.registration ??= this.performRegistration().finally(() => {
      this.registration = undefined;
    });
    return this.registration;
  }

  private async performRegistration(): Promise<DriverRegistrationResult> {
    const startedAt = Date.now();
    const jarPaths = await this.collectJars();
    const driverClassNames = vscode.workspace
      .getConfiguration()
      .get<string[]>(Config.driverClassNames, [])
      .map((name) => name.trim())
      .filter((name) => name.length > 0);

    log.info(
      t(
        'Loading {0} driver jar(s) and {1} explicit class name(s)',
        jarPaths.length,
        driverClassNames.length,
      ),
    );
    log.debug(t('Scanning for driver jars took {0} ms', Date.now() - startedAt));

    // A timeout rather than waiting forever: registering scans jars and instantiates drivers, and a
    // driver that blocks in its static initialiser would otherwise leave activation stuck with no
    // driver classpath and no message. The bridge may still finish; a later connect reloads anyway.
    const result = await this.bridge.request<DriverRegistrationResult>(
      Methods.driverRegister,
      { jarPaths, driverClassNames },
      { timeoutMs: 120_000 },
    );

    this.jarPaths = result.jarPaths ?? jarPaths;
    this.drivers = result.drivers ?? [];
    this.failures = result.failures ?? [];

    for (const failure of this.failures) {
      log.warn(
        t(
          'Driver not loaded ({0}) from {1}: {2}',
          failure.driverClassName ?? t('an unknown class name'),
          failure.jar ?? t('an unknown jar'),
          failure.message,
        ),
      );
    }
    for (const stale of result.staleDrivers ?? []) {
      log.warn(
        t("Driver '{0}' was replaced or removed; connections using it were closed", stale),
      );
    }

    // Included in the line rather than beside it: a cold bridge starts here, so this number contains
    // the JVM start, the jar scan and the class loading that a first connect otherwise pays for.
    log.info(t('Loaded {0} JDBC driver(s) in {1} ms', this.drivers.length, Date.now() - startedAt));
    this.emitter.fire();
    return result;
  }

  /**
   * Gathers every jar the user has made available.
   *
   * Two sources: the managed folder, and whatever `open-dbclient.driverPaths` points at. Each entry
   * there may be a directory (scanned for jars directly inside it) or a jar file itself. Recursive
   * scanning is deliberately not done - pointing the setting at a Maven cache would otherwise walk
   * tens of thousands of files and take tens of seconds.
   */
  async collectJars(): Promise<string[]> {
    const folders = [this.driverFolder];
    const explicitFiles: string[] = [];

    for (const configured of vscode.workspace.getConfiguration().get<string[]>(Config.driverPaths, [])) {
      const expanded = expandHome(configured.trim());
      if (!expanded) {
        continue;
      }
      if (extname(expanded).toLowerCase() === '.jar') {
        explicitFiles.push(isAbsolute(expanded) ? expanded : resolve(expanded));
      } else {
        folders.push(isAbsolute(expanded) ? expanded : resolve(expanded));
      }
    }

    const found = new Set<string>();
    for (const folder of folders) {
      for (const jar of await listJarsIn(folder)) {
        found.add(jar);
        if (found.size >= MAX_JARS) {
          log.warn(
            t("Stopped after {0} driver jars; check the 'driverPaths' setting", MAX_JARS),
          );
          break;
        }
      }
    }
    for (const file of explicitFiles) {
      if (await isFile(file)) {
        found.add(file);
      } else {
        log.warn(t("'driverPaths' entry is not a file: {0}", file));
      }
    }

    return [...found].sort();
  }

  /** Creates the managed driver folder if it does not exist and returns its path. */
  async ensureFolder(): Promise<string> {
    const folder = this.driverFolder;
    await mkdir(folder, { recursive: true });
    return folder;
  }

  /** Opens the managed driver folder in the operating system's file manager. */
  async openFolder(): Promise<void> {
    const folder = await this.ensureFolder();
    const opened = await vscode.env.openExternal(vscode.Uri.file(folder));
    if (!opened) {
      // Headless and remote sessions have no file manager; surfacing the path is the fallback.
      await vscode.window.showInformationMessage(t('The JDBC driver folder is at {0}', folder));
    }
  }

  /**
   * Copies jars chosen by the user into the managed folder.
   *
   * Copying rather than referencing keeps the setup portable: the profile only needs to know a
   * driver class name, not where a jar happened to live on one machine.
   */
  async addJars(): Promise<DriverInfo[]> {
    const selection = await vscode.window.showOpenDialog({
      canSelectMany: true,
      canSelectFiles: true,
      canSelectFolders: false,
      openLabel: t('Add JDBC driver'),
      filters: { [t('JDBC driver jar')]: ['jar'] },
    });
    if (!selection || selection.length === 0) {
      return [];
    }

    const folder = await this.ensureFolder();
    const copied: string[] = [];

    for (const uri of selection) {
      const target = join(folder, basename(uri.fsPath));
      try {
        if (await isFile(target)) {
          const answer = await vscode.window.showWarningMessage(
            t('{0} is already in the driver folder. Replace it?', basename(target)),
            { modal: true },
            t('Replace'),
          );
          if (answer !== t('Replace')) {
            continue;
          }
        }
        await copyFile(uri.fsPath, target);
        copied.push(target);
        log.info(t('Copied driver jar into the driver folder: {0}', basename(target)));
      } catch (error) {
        log.error(error, t('Could not copy {0}', uri.fsPath));
        void vscode.window.showErrorMessage(
          t('Could not copy {0}: {1}', basename(uri.fsPath), describeError(error)),
        );
      }
    }

    if (copied.length === 0) {
      return [];
    }
    await this.register();
    return [...this.drivers];
  }

  /**
   * Downloads a driver jar from Maven Central by coordinates.
   *
   * Only the requested artifact is fetched. Maven's dependency resolution is not implemented: it
   * would mean parsing POMs and picking a version from a graph, and getting that subtly wrong is
   * worse than the honest alternative. When a driver needs companion jars - sqlite-jdbc needs
   * slf4j-api, for instance - the bridge reports a missing class naming it, and the user can add
   * that jar too.
   */
  async downloadDriver(): Promise<DriverInfo[]> {
    const coordinates = await vscode.window.showInputBox({
      title: t('Download a JDBC driver from Maven Central'),
      prompt: t('Coordinates as groupId:artifactId:version. Separate several with spaces or commas.'),
      placeHolder: 'org.postgresql:postgresql:42.7.4',
      validateInput: validateCoordinates,
    });
    if (!coordinates) {
      return [];
    }

    const requests = coordinates
      .split(/[\s,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    const folder = await this.ensureFolder();
    const downloaded: string[] = [];

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('Downloading JDBC driver') },
      async (progress) => {
        for (const request of requests) {
          const [group, artifact, version] = request.split(':');
          const fileName = `${artifact}-${version}.jar`;
          progress.report({ message: fileName });

          const url = `${MAVEN_CENTRAL}/${group.replace(/\./g, '/')}/${artifact}/${version}/${fileName}`;
          const target = join(folder, fileName);
          try {
            if (await isFile(target)) {
              // Asked before the download, not after: replacing a jar that is in use is the user's call, and
              // checking first means a refused replace costs nothing.
              const answer = await vscode.window.showWarningMessage(
                t('{0} is already in the driver folder. Replace it?', fileName),
                { modal: true },
                t('Replace'),
              );
              if (answer !== t('Replace')) {
                continue;
              }
            }

            const bytes = await downloadJar(url, target);
            downloaded.push(target);
            log.info(
              t('Downloaded {0} ({1} KiB) from {2}', fileName, (bytes / 1024).toFixed(0), url),
            );
          } catch (error) {
            log.error(error, t('Could not download {0}', request));
            void vscode.window.showErrorMessage(
              t('Could not download {0}: {1}', request, describeError(error)),
            );
          }
        }
      },
    );

    if (downloaded.length === 0) {
      return [];
    }

    const result = await this.register();

    // A jar that downloaded cleanly but fails to load almost always means a missing dependency, and
    // saying so here saves the user from reading a NoClassDefFoundError and guessing.
    for (const failure of result.failures ?? []) {
      if (downloaded.some((jar) => jar === failure.jar)) {
        void vscode.window.showWarningMessage(
          t(
            '{0} downloaded but its driver could not load: {1}. The driver may need additional jars, which can be added with the same download command.',
            basename(failure.jar ?? ''),
            failure.message,
          ),
        );
      }
    }

    return [...this.drivers];
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.emitter.dispose();
  }
}

/**
 * Fetches one jar from Maven Central and writes it into place.
 *
 * Three guarantees beyond a plain `fetch` + `writeFile`:
 *
 * - **The response is bounded in time and size.** A stalled connection otherwise leaves the progress
 *   notification spinning for the session, and `arrayBuffer()` would buffer however much the server sends.
 * - **Redirects may not leave Maven Central.** A redirect is legitimate (the CDN serves the same artifact),
 *   but a redirect to another host means the bytes are no longer the artifact that was asked for.
 * - **The file appears atomically.** Written to `${target}.download` and renamed: a half-written jar in the
 *   driver folder is worse than no jar, because it is scanned and reported as a corrupt driver on every
 *   start. The temporary name does not end in `.jar`, so a crash between the two steps leaves it ignored.
 * - **The bytes match Maven Central's published checksum.** The `.sha1` sidecar is fetched first and
 *   is required; a download without a verifiable digest is discarded rather than installed.
 *
 * @returns the number of bytes written
 */
async function downloadJar(url: string, target: string): Promise<number> {
  const expectedSha1 = await fetchChecksum(url);
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(
      t('Maven Central responded with {0} {1}', response.status, response.statusText),
    );
  }

  const finalUrl = new URL(response.url);
  if (finalUrl.hostname !== MAVEN_HOST) {
    throw new Error(
      t('The download was redirected away from Maven Central (to {0})', finalUrl.hostname),
    );
  }

  const body = response.body;
  if (!body) {
    throw new Error(t('Maven Central returned an empty response for {0}', url));
  }

  const temporary = `${target}.download`;
  try {
    const file = await open(temporary, 'w');
    let bytes = 0;
    const sha1 = createHash('sha1');
    try {
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        bytes += value.byteLength;
        if (bytes > MAX_DOWNLOAD_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error(
            t(
              'The download exceeded the {0} MiB limit and was cancelled',
              Math.round(MAX_DOWNLOAD_BYTES / (1024 * 1024)),
            ),
          );
        }
        sha1.update(value);
        await file.write(value);
      }
    } finally {
      await file.close();
    }
    const actualSha1 = sha1.digest('hex');
    if (actualSha1 !== expectedSha1) {
      throw new Error(t('The downloaded file did not match its Maven Central SHA-1 checksum'));
    }
    await rename(temporary, target);
    return bytes;
  } catch (error) {
    // Clean up the partial file: it is not a jar, but it would still be scanned. A failure to remove it must
    // not hide the reason the download failed.
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Fetches and parses the `.sha1` sidecar that Maven Central publishes next to every artifact.
 *
 * The sidecar is required, not best-effort: installing an artifact whose digest could not be
 * verified would quietly restore the very risk this check exists to remove.
 */
async function fetchChecksum(url: string): Promise<string> {
  const response = await fetch(`${url}.sha1`, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(t('Maven Central did not provide a SHA-1 checksum for {0}', url));
  }
  const finalUrl = new URL(response.url);
  if (finalUrl.hostname !== MAVEN_HOST) {
    throw new Error(
      t('The download was redirected away from Maven Central (to {0})', finalUrl.hostname),
    );
  }
  const expected = parseMavenSha1(await response.text());
  if (!expected) {
    throw new Error(t('Maven Central returned an invalid SHA-1 checksum for {0}', url));
  }
  return expected;
}

/** Expands a leading `~` so settings can use the shorthand users expect. */
function expandHome(path: string): string {
  if (!path) {
    return '';
  }
  if (path === '~') {
    return homedir();
  }
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

async function listJarsIn(folder: string): Promise<string[]> {
  try {
    const entries = await readdir(folder, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.jar'))
      .map((entry) => join(folder, entry.name))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(t('Could not read the driver folder {0}: {1}', folder, describeError(error)));
    }
    return [];
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function validateCoordinates(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return t('Enter at least one groupId:artifactId:version');
  }
  for (const entry of trimmed.split(/[\s,]+/)) {
    const parts = entry.split(':');
    if (parts.length !== 3 || parts.some((part) => part.trim().length === 0)) {
      return t("'{0}' is not groupId:artifactId:version", entry);
    }
    if (entry.includes('..') || entry.includes('/') || entry.includes('\\')) {
      return t("'{0}' contains characters that are not valid in Maven coordinates", entry);
    }
  }
  return undefined;
}
