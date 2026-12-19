#!/usr/bin/env node
/**
 * Downloads the latest VSCodium for the current platform and prints the executable path.
 *
 * The integration suite needs a real VSCodium, and CI runners do not ship one. This script is
 * cross-platform so the same workflow works on Ubuntu and macOS (and locally on Windows).
 *
 * Output contract: the executable path is the only thing written to stdout; progress and errors go
 * to stderr. That allows `exe=$(node ...)` in a workflow step.
 *
 * Usage:
 *   node scripts/integration/install-vscodium.mjs
 *   node scripts/integration/install-vscodium.mjs --dry-run   # print the asset it would download
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const base = join(root, '.build', 'vscodium');
const releasesApi = 'https://api.github.com/repos/VSCodium/vscodium/releases/latest';
const ARCH = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : process.arch;
const PLATFORM = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
const ARCHIVE_SUFFIX = PLATFORM === 'linux' ? '.tar.gz' : '.zip';
const ASSET_PREFIX = `VSCodium-${PLATFORM}-${ARCH}-`;

const dryRun = process.argv.includes('--dry-run');

function log(message) {
  process.stderr.write(`[vscodium] ${message}\n`);
}

function authorizationHeaders() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'open-dbclient-ci', ...authorizationHeaders() },
  });
  if (!response.ok) {
    throw new Error(`GET ${url} failed: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

async function download(url, target) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'open-dbclient-ci', ...authorizationHeaders() },
  });
  if (!response.ok) {
    throw new Error(`GET ${url} failed: ${response.status} ${response.statusText}`);
  }
  if (!response.body) {
    throw new Error(`GET ${url} returned no body`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(target));
}

async function sha256OfFile(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

function parseSha256(text) {
  const match = /(?:^|[^0-9a-fA-F])([0-9a-fA-F]{64})(?![0-9a-fA-F])/.exec(text);
  return match?.[1]?.toLowerCase();
}

function findFiles(dir, predicate, found = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    let info;
    try {
      info = statSync(full);
    } catch {
      continue;
    }
    if (info.isDirectory()) {
      findFiles(full, predicate, found);
    } else if (info.isFile() && predicate(full)) {
      found.push(full);
    }
  }
  return found;
}

function executableIn(extracted) {
  if (PLATFORM === 'win32') {
    const matches = findFiles(extracted, (path) => /[\\/]VSCodium\.exe$/i.test(path));
    return matches.sort((a, b) => a.length - b.length)[0];
  }
  if (PLATFORM === 'darwin') {
    const apps = readdirSync(extracted).filter((name) => name.endsWith('.app'));
    for (const app of apps) {
      for (const name of ['VSCodium', 'Electron']) {
        const candidate = join(extracted, app, 'Contents', 'MacOS', name);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
    return undefined;
  }
  // Linux: prefer the `bin/codium` launcher, then any codium executable.
  const candidates = findFiles(
    extracted,
    (path) => /[\\/]bin[\\/]codium$/.test(path) || /[\\/]codium$/.test(path),
  );
  return candidates.sort((a, b) => a.length - b.length)[0];
}

function extract(archive, target) {
  mkdirSync(target, { recursive: true });
  // Keep the child's stdout quiet: stdout of this script is the executable path contract.
  const quietStdout = { stdio: ['ignore', 'ignore', 'inherit'] };
  if (PLATFORM === 'linux') {
    execFileSync('tar', ['-xzf', archive, '-C', target], quietStdout);
  } else if (PLATFORM === 'darwin') {
    execFileSync('ditto', ['-x', '-k', archive, target], quietStdout);
    try {
      // GitHub's runner marks downloads; clear it so the app can be launched in the test window.
      execFileSync('xattr', ['-dr', 'com.apple.quarantine', target], { stdio: 'ignore' });
    } catch {
      // Not fatal: the attribute may not exist, or xattr may not be available.
    }
  } else {
    // Windows 10+ includes bsdtar, which extracts zip archives.
    execFileSync('tar', ['-xf', archive, '-C', target], quietStdout);
  }
}

async function main() {
  log(`platform ${PLATFORM}/${ARCH}`);
  const release = await fetchJson(releasesApi);
  const asset = release.assets.find(
    (entry) => entry.name.startsWith(ASSET_PREFIX) && entry.name.endsWith(ARCHIVE_SUFFIX),
  );
  if (!asset) {
    const names = release.assets
      .map((entry) => entry.name)
      .filter((name) => name.startsWith(ASSET_PREFIX))
      .join(', ');
    throw new Error(`no asset matching ${ASSET_PREFIX}*${ARCHIVE_SUFFIX}; found: ${names || 'none'}`);
  }
  log(`release ${release.tag_name}: ${asset.name}`);
  if (dryRun) {
    process.stdout.write(asset.name);
    return;
  }

  const checksumAsset = release.assets.find((entry) => entry.name === `${asset.name}.sha256`);
  if (!checksumAsset) {
    throw new Error(`no SHA-256 sidecar for ${asset.name}`);
  }
  const checksumResponse = await fetch(checksumAsset.browser_download_url, {
    headers: { 'User-Agent': 'open-dbclient-ci', ...authorizationHeaders() },
  });
  if (!checksumResponse.ok) {
    throw new Error(`could not fetch the checksum for ${asset.name}: ${checksumResponse.status}`);
  }
  const expectedSha256 = parseSha256(await checksumResponse.text());
  if (!expectedSha256) {
    throw new Error(`invalid SHA-256 checksum for ${asset.name}`);
  }

  rmSync(base, { recursive: true, force: true });
  mkdirSync(base, { recursive: true });
  const archive = join(base, asset.name);
  log(`downloading ${asset.name}`);
  await download(asset.browser_download_url, archive);

  const actualSha256 = await sha256OfFile(archive);
  if (actualSha256 !== expectedSha256) {
    throw new Error(`${asset.name} failed SHA-256 verification`);
  }
  log('checksum verified');

  const extracted = join(base, 'extracted');
  extract(archive, extracted);
  const executable = executableIn(extracted);
  if (!executable) {
    throw new Error(`could not find the VSCodium executable under ${relative(root, extracted)}`);
  }
  log(`executable: ${relative(root, executable)}`);
  process.stdout.write(executable);
}

main().catch((error) => {
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
