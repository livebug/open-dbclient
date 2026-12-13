/**
 * Pure helpers for turning a configured JDK location and a `java -version` transcript into values the
 * locator can act on.
 *
 * Kept apart from `JavaLocator` on purpose: the locator talks to VS Code and to the environment, which
 * makes it impossible to import from a plain Node unit test. These functions are the part whose edge
 * cases actually bite - a pasted path arrives quoted and with a trailing separator, and the version
 * format changed between Java 8 and 9 - so they live where they can be tested directly.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

/** Quotes a user may wrap a pasted path in, from a shell or a file manager. */
const QUOTES = ['"', "'"];

/**
 * Cleans up a user-supplied JDK home directory.
 *
 * Three things happen, each because the raw value is what people actually paste:
 *
 * 1. surrounding whitespace and a matching pair of surrounding quotes are removed - copying a path in
 *    Explorer or from a shell prompt brings them along, and `join('"C:\\Java"', 'bin')` names a
 *    directory that does not exist;
 * 2. a leading `~` is expanded, because a settings file is still a shell-shaped place to write a path;
 * 3. trailing separators are dropped, because string-joining a path that already ends in one produces
 *    a doubled separator that some tools accept and others do not.
 *
 * A bare drive root keeps its separator: `C:\` shortened to `C:` stops being an absolute path.
 */
export function normalizeJavaHome(value: string): string {
  let home = value.trim();
  if (!home) {
    return '';
  }

  const quote = home[0];
  if (home.length >= 2 && QUOTES.includes(quote) && home.endsWith(quote)) {
    home = home.slice(1, -1).trim();
  }

  home = expandTilde(home);

  while (home.length > 1 && /[\\/]$/.test(home)) {
    if (/^[A-Za-z]:[\\/]$/.test(home)) {
      break;
    }
    home = home.slice(0, -1);
  }
  return home;
}

/**
 * Builds the `java` executable path for a JDK home directory.
 *
 * A user may point the setting at either the home directory or the binary itself; both are accepted,
 * because the second is what a "which java" answer looks like and rejecting it would be pedantry.
 */
export function javaExecutable(javaHome: string): string {
  const home = normalizeJavaHome(javaHome);
  const binary = process.platform === 'win32' ? 'java.exe' : 'java';
  if (home && /[\\/]bin[\\/](java|java\.exe)$/i.test(home)) {
    return home;
  }
  if (!home) {
    return binary;
  }
  return join(home, 'bin', binary);
}

/**
 * Parses a major version out of `java -version` output.
 *
 * The format has changed over time and getting it wrong silently disables the extension for everyone
 * on an older JDK:
 *
 * ```
 * java version "1.8.0_392"          // Java 8 and earlier, note the leading 1
 * openjdk version "21.0.11"         // Java 9 and later, on stderr
 * openjdk 21.0.11 2026-04-21        // `java --version`, on stdout
 * ```
 */
export function parseJavaVersion(output: string): { major: number; version: string } | undefined {
  const quoted = /version\s+"([^"]+)"/.exec(output);
  const bare = /^(?:openjdk|java)\s+(\d[\w.+-]*)/m.exec(output);
  const raw = quoted?.[1] ?? bare?.[1];
  if (!raw) {
    return undefined;
  }

  const parts = raw.split(/[._+-]/);
  let major = Number(parts[0]);
  if (major === 1 && parts.length > 1) {
    // 1.8.0_392 is Java 8, not Java 1.
    major = Number(parts[1]);
  }
  if (!Number.isInteger(major) || major <= 0) {
    return undefined;
  }
  return { major, version: raw };
}

function expandTilde(path: string): string {
  if (path === '~') {
    return homedir();
  }
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    return join(homedir(), path.slice(2));
  }
  return path;
}
