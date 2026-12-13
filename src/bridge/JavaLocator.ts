import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as vscode from 'vscode';

import { Config, MINIMUM_JAVA_VERSION } from '../constants';
import { t } from '../util/i18n';
import { describeError, log } from '../util/logger';
import { javaExecutable, normalizeJavaHome, parseJavaVersion } from './JavaHome';

// Re-exported so the locator stays the module callers and tests look for, while the pure part lives in a
// file that a plain Node test can import without the editor API.
export { javaExecutable, normalizeJavaHome, parseJavaVersion } from './JavaHome';

const execFileAsync = promisify(execFile);

/** How long one candidate gets to answer `-version` before it counts as unusable. */
const PROBE_TIMEOUT_MS = 10_000;

/** A usable Java installation. */
export interface JavaRuntime {
  readonly executable: string;
  /** Version string exactly as the JVM reported it. */
  readonly version: string;
  readonly majorVersion: number;
  /** Where the executable was found, for diagnostics. */
  readonly source: 'setting' | 'JAVA_HOME' | 'PATH';
}

/** Raised when no Java new enough to run the bridge could be found. */
export class JavaNotFoundError extends Error {
  constructor(readonly guidance: string) {
    super(t('No suitable Java installation was found.'));
    this.name = 'JavaNotFoundError';
  }
}

/**
 * The last successful lookup, keyed by the inputs that decide where Java is looked for.
 *
 * Probing spawns `java -version` once per candidate, and the bridge is restarted on demand, so without
 * this the same processes are paid for on every restart - and on Windows those spawns are not cheap. The
 * key is derived from the settings and the environment rather than invalidated explicitly, so a changed
 * setting cannot be served a stale answer: it simply maps to a different key.
 */
let cachedRuntime: { readonly key: string; readonly runtime: JavaRuntime } | undefined;

/**
 * Finds a Java installation capable of running the bridge.
 *
 * Candidates are tried in order of how explicit they are - a user's configured path beats the
 * environment, which beats whatever happens to be on `PATH`. Every candidate is probed rather than
 * trusted, because a stale `JAVA_HOME` pointing at an uninstalled JDK is common and would otherwise
 * produce a confusing spawn failure later.
 *
 * @throws JavaNotFoundError with guidance naming each location that was checked
 */
export async function locateJava(): Promise<JavaRuntime> {
  // Normalised before it is used as a cache key so `"C:\jdk\"` and `C:\jdk` are recognised as the same
  // installation instead of triggering a second round of probes.
  const configuredHome = normalizeJavaHome(
    vscode.workspace.getConfiguration().get<string>(Config.javaHome, '').trim(),
  );
  const environmentHome = normalizeJavaHome(process.env.JAVA_HOME ?? '');
  const key = `${configuredHome}|${environmentHome}|${process.env.PATH ?? ''}`;

  if (cachedRuntime?.key === key) {
    log.trace(t('Reusing the Java lookup result from earlier in this session'));
    return cachedRuntime.runtime;
  }

  const candidates: Array<{ executable: string; source: JavaRuntime['source'] }> = [];
  if (configuredHome) {
    candidates.push({ executable: javaExecutable(configuredHome), source: 'setting' });
  }
  if (environmentHome) {
    candidates.push({ executable: javaExecutable(environmentHome), source: 'JAVA_HOME' });
  }
  candidates.push({ executable: 'java', source: 'PATH' });

  const rejected: string[] = [];
  for (const candidate of candidates) {
    const { runtime, reason } = await probeJava(candidate.executable, candidate.source);
    if (!runtime) {
      rejected.push(
        t(
          '{0} ({1}) could not be run: {2}',
          candidate.executable,
          candidate.source,
          reason ?? t('unknown error'),
        ),
      );
      continue;
    }
    if (runtime.majorVersion < MINIMUM_JAVA_VERSION) {
      rejected.push(
        t(
          '{0} ({1}) is Java {2}, and version {3} or newer is required',
          candidate.executable,
          candidate.source,
          runtime.majorVersion,
          MINIMUM_JAVA_VERSION,
        ),
      );
      continue;
    }
    log.info(
      t('Using Java {0} from {1} ({2})', runtime.version, candidate.source, runtime.executable),
    );
    cachedRuntime = { key, runtime };
    return runtime;
  }

  throw new JavaNotFoundError(buildGuidance(rejected));
}

/**
 * Runs `java -version` and parses the result, also reporting why a candidate was refused.
 *
 * Every JDK writes this to stderr, and some exit non-zero for unrelated reasons, so the error path is
 * inspected for version text too rather than treating a non-zero exit as "not Java". The reason travels
 * back with a failed probe so the guidance block can say "no executable was found at that path" instead
 * of the unhelpful "could not be run".
 */
async function probeJava(
  executable: string,
  source: JavaRuntime['source'],
): Promise<{ runtime?: JavaRuntime; reason?: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(executable, ['-version'], {
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    const runtime = toRuntime(executable, source, `${stdout}\n${stderr}`);
    return runtime ? { runtime } : { reason: t('its version could not be determined') };
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr;
    if (typeof stderr === 'string') {
      const runtime = toRuntime(executable, source, stderr);
      if (runtime) {
        return { runtime };
      }
    }
    log.debug(`Java probe of '${executable}' failed: ${describeError(error)}`);
    return { reason: describeProbeFailure(error) };
  }
}

/**
 * Turns a probe failure into something a user can act on.
 *
 * `spawn java ENOENT` is what Node says; "no executable was found at that path" is what the user needs,
 * because the fix - point the setting at a real JDK - follows from it.
 */
function describeProbeFailure(error: unknown): string {
  const candidate = error as { code?: unknown; killed?: unknown };
  if (candidate?.killed === true) {
    return t('it did not respond within {0} ms', PROBE_TIMEOUT_MS);
  }
  if (typeof candidate?.code === 'string') {
    switch (candidate.code) {
      case 'ENOENT':
        return t('no executable was found at that path');
      case 'EACCES':
      case 'EPERM':
        return t('it could not be executed (permission denied)');
      default:
        return t('it could not be executed ({0})', candidate.code);
    }
  }
  return describeError(error);
}

function toRuntime(
  executable: string,
  source: JavaRuntime['source'],
  output: string,
): JavaRuntime | undefined {
  const parsed = parseJavaVersion(output);
  return parsed ? { executable, source, version: parsed.version, majorVersion: parsed.major } : undefined;
}

function buildGuidance(rejected: readonly string[]): string {
  const checks = rejected.length > 0
    ? rejected.map((line) => `  - ${line}`).join('\n')
    : t('  - no candidates were available');

  return [
    t('Open DB Client needs Java {0} or newer to run its JDBC bridge.', MINIMUM_JAVA_VERSION),
    '',
    t('Checked:'),
    checks,
    '',
    t('Fix this by installing a JDK and either adding it to PATH, setting JAVA_HOME, or pointing the'),
    t("'{0}' setting at the installation directory.", 'open-dbclient.javaHome'),
  ].join('\n');
}
