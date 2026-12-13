#!/usr/bin/env node
/**
 * Cross-checks `analyzer.split` against the TypeScript statement scanner on the shared corpus.
 *
 * 022 §8 asks for a shadow comparison before the consumer switches its main path: the same script,
 * split on both sides, statement by statement. The corpus lives in the Go repository
 * (`testdata/serve/split`) and is vendored here by sha256 (`testdata/analyzer/split`), so neither
 * side can quietly grow its own fixtures.
 *
 * Run:
 *   node scripts/compare-split.mjs                 compare the vendored corpus with the Go binary
 *   node scripts/compare-split.mjs --generate      regenerate *.expected.json + manifest.sha256
 *                                                  from the TS scanner (canonical corpus)
 *   node scripts/compare-split.mjs --sync          copy the canonical corpus to the vendored mirror
 *
 * Options:
 *   --corpus <dir>    corpus directory for --generate / comparison
 *   --binary <path>   sql-analyzer executable (default: the e2e build, or $SQL_ANALYZER_BIN)
 *   --dialect <name>  dialect passed to analyzer.split (default: stasql)
 *
 * Exit code 0 only when every statement range, every committed expected file, the manifest and the
 * vendored mirror all agree.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitStatements } from '../src/util/sqlStatementParser.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CANONICAL_DIR = resolve(root, '..', 'antlr4-sql-go', 'testdata', 'serve', 'split');
const MIRROR_DIR = join(root, 'testdata', 'analyzer', 'split');
const DEFAULT_BINARY =
  process.env.SQL_ANALYZER_BIN ??
  resolve(root, '..', '.orchestration', 'e2e', process.platform === 'win32' ? 'sql-analyzer.exe' : 'sql-analyzer');

const options = {
  mode: 'compare',
  corpus: undefined,
  binary: DEFAULT_BINARY,
  dialect: 'stasql',
};

function usage(exitCode) {
  const text =
    'Usage: node scripts/compare-split.mjs [--generate | --sync] [--corpus <dir>] [--binary <path>] [--dialect <name>]';
  (exitCode === 0 ? console.log : console.error)(text);
  process.exit(exitCode);
}

for (let index = 2; index < process.argv.length; index++) {
  const arg = process.argv[index];
  switch (arg) {
    case '--generate':
      options.mode = 'generate';
      break;
    case '--sync':
      options.mode = 'sync';
      break;
    case '--corpus':
      options.corpus = process.argv[++index];
      break;
    case '--binary':
      options.binary = process.argv[++index];
      break;
    case '--dialect':
      options.dialect = process.argv[++index];
      break;
    case '--help':
    case '-h':
      usage(0);
      break;
    default:
      console.error(`Unknown option: ${arg}`);
      usage(2);
  }
}

// ---------------------------------------------------------------------------
// corpus helpers
// ---------------------------------------------------------------------------

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

const isBundleFile = (name) => name.endsWith('.sql') || name.endsWith('.expected.json');

function sqlFiles(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
}

function bundleFiles(dir) {
  return readdirSync(dir).filter(isBundleFile).sort();
}

const expectedNameFor = (sqlName) => `${sqlName.slice(0, -'.sql'.length)}.expected.json`;

/**
 * Serializes ranges one per line. The shape is deliberately flat - a range list, nothing else - so
 * the file reads as a fixture rather than as a second implementation of the protocol.
 */
function formatExpected(ranges) {
  if (ranges.length === 0) {
    return '[]\n';
  }
  const rows = ranges.map(
    (range) =>
      `  { "start": { "line": ${range.start.line}, "character": ${range.start.character} }, ` +
      `"end": { "line": ${range.end.line}, "character": ${range.end.character} } }`,
  );
  return `[\n${rows.join(',\n')}\n]\n`;
}

function readExpected(file) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed)) {
    throw new Error(`${file}: expected a JSON array of ranges`);
  }
  return parsed;
}

function readManifest(dir) {
  const file = join(dir, 'manifest.sha256');
  const entries = new Map();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) {
      continue;
    }
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!match) {
      throw new Error(`${file}: malformed line: ${line}`);
    }
    entries.set(match[2], match[1]);
  }
  return entries;
}

function writeManifest(dir) {
  const lines = bundleFiles(dir).map((name) => `${sha256(readFileSync(join(dir, name)))}  ${name}`);
  writeFileSync(join(dir, 'manifest.sha256'), `${lines.join('\n')}\n`);
  return lines.length;
}

/**
 * Maps a UTF-16 offset to a zero-based line/character position.
 *
 * The TS scanner reports JS string offsets, which are already UTF-16 code units; the Go side calls
 * utf16Len on the byte slice. Counting only '\n' as a line break keeps CRLF fixtures aligned.
 */
function positionAt(text, offset) {
  let line = 0;
  let lineStart = 0;
  for (let index = 0; index < offset; index++) {
    if (text.charCodeAt(index) === 10) {
      line++;
      lineStart = index + 1;
    }
  }
  return { line, character: offset - lineStart };
}

function tsRanges(text) {
  return splitStatements(text).map((statement) => ({
    start: positionAt(text, statement.start),
    end: positionAt(text, statement.end),
  }));
}

// ---------------------------------------------------------------------------
// comparison helpers
// ---------------------------------------------------------------------------

const samePosition = (a, b) => a?.line === b?.line && a?.character === b?.character;
const sameRange = (a, b) => samePosition(a?.start, b?.start) && samePosition(a?.end, b?.end);
const sameRanges = (a, b) => a.length === b.length && a.every((range, index) => sameRange(range, b[index]));

const rangeText = (range) =>
  range ? `${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}` : '(none)';

/** Prints the source lines around the competing ranges, with a caret at each start. */
function printContext(text, ranges) {
  const lines = text.split('\n');
  const startLine = Math.max(0, Math.min(...ranges.map((range) => range.start.line)) - 1);
  const endLine = Math.min(lines.length - 1, Math.max(...ranges.map((range) => range.end.line)) + 1);
  for (let line = startLine; line <= endLine; line++) {
    console.log(`    ${String(line + 1).padStart(4)} | ${lines[line].replace(/\r$/, '')}`);
    const columns = [...new Set(ranges.filter((range) => range.start.line === line).map((range) => range.start.character))];
    if (columns.length > 0) {
      const markers = Array.from({ length: Math.max(...columns) + 1 }, () => ' ');
      for (const column of columns) {
        markers[column] = '^';
      }
      console.log(`         | ${markers.join('')}`);
    }
  }
}

// ---------------------------------------------------------------------------
// NDJSON client
// ---------------------------------------------------------------------------

class AnalyzerServer {
  /** @param {import('node:child_process').ChildProcess} child */
  constructor(child) {
    this.child = child;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.exitCode = null;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onData(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });
    child.on('exit', (code) => {
      this.exitCode = code;
      for (const resolvePending of this.pending.values()) {
        resolvePending({ ok: false, error: { code: 'EXITED', message: `analyzer exited with ${code}` } });
      }
      this.pending.clear();
    });
  }

  static async start(binary) {
    if (!existsSync(binary)) {
      throw new Error(`analyzer binary not found: ${binary}`);
    }
    const child = spawn(binary, ['--mode', 'serve'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    await new Promise((resolveSpawn, rejectSpawn) => {
      child.once('spawn', resolveSpawn);
      child.once('error', rejectSpawn);
    });
    return new AnalyzerServer(child);
  }

  onData(chunk) {
    this.buffer += chunk;
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '').trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) {
        continue;
      }
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        continue; // stdout noise is not part of the contract; the response id below is what matters
      }
      if (frame.id == null) {
        continue;
      }
      const resolvePending = this.pending.get(frame.id);
      if (resolvePending) {
        this.pending.delete(frame.id);
        resolvePending(frame);
      }
    }
  }

  call(method, params, timeoutMs = 10000) {
    const id = this.nextId++;
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, (frame) => {
        clearTimeout(timer);
        resolveCall(frame);
      });
      this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  async close() {
    if (this.exitCode === null) {
      try {
        await this.call('system.shutdown', {}, 2000);
      } catch {
        // Fall through to kill; the child must not outlive this script.
      }
    }
    try {
      this.child.stdin.end();
    } catch {
      // stdin may already be closed after shutdown
    }
    if (this.exitCode === null) {
      await new Promise((resolveExit) => {
        const timer = setTimeout(() => resolveExit(), 1500);
        this.child.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
    if (this.exitCode === null) {
      try {
        this.child.kill();
      } catch {
        // already gone
      }
      await new Promise((resolveExit) => {
        const timer = setTimeout(() => resolveExit(), 1500);
        this.child.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
  }
}

// ---------------------------------------------------------------------------
// modes
// ---------------------------------------------------------------------------

function generate(dir) {
  const files = sqlFiles(dir);
  for (const name of files) {
    const text = readFileSync(join(dir, name), 'utf8');
    writeFileSync(join(dir, expectedNameFor(name)), formatExpected(tsRanges(text)));
  }
  const count = writeManifest(dir);
  console.log(`generated ${files.length} expected file(s) and manifest (${count} entries) in ${dir}`);
}

function sync() {
  if (!existsSync(join(CANONICAL_DIR, 'manifest.sha256'))) {
    throw new Error(`canonical manifest missing: ${join(CANONICAL_DIR, 'manifest.sha256')}`);
  }
  mkdirSync(MIRROR_DIR, { recursive: true });
  const names = ['manifest.sha256', ...bundleFiles(CANONICAL_DIR)];
  for (const name of names) {
    copyFileSync(join(CANONICAL_DIR, name), join(MIRROR_DIR, name));
  }
  console.log(`copied ${names.length} file(s) from ${CANONICAL_DIR} to ${MIRROR_DIR}`);
}

/** Returns `{ status, problem }` for the vendored mirror; a missing canonical repo is not a mismatch. */
function verifyMirror() {
  if (!existsSync(CANONICAL_DIR)) {
    return { status: 'skipped', problem: null };
  }
  if (!existsSync(MIRROR_DIR)) {
    return { status: 'mismatch', problem: `mirror missing: ${MIRROR_DIR} (run --sync)` };
  }
  if (!existsSync(join(MIRROR_DIR, 'manifest.sha256'))) {
    return { status: 'mismatch', problem: `mirror manifest missing: ${join(MIRROR_DIR, 'manifest.sha256')} (run --sync)` };
  }
  const canonical = bundleFiles(CANONICAL_DIR);
  const mirror = bundleFiles(MIRROR_DIR);
  const canonicalSet = new Set(canonical);
  const mirrorSet = new Set(mirror);
  for (const name of canonical) {
    if (!mirrorSet.has(name)) {
      return { status: 'mismatch', problem: `mirror is missing ${name}` };
    }
    if (sha256(readFileSync(join(CANONICAL_DIR, name))) !== sha256(readFileSync(join(MIRROR_DIR, name)))) {
      return { status: 'mismatch', problem: `mirror copy differs: ${name}` };
    }
  }
  for (const name of mirror) {
    if (!canonicalSet.has(name)) {
      return { status: 'mismatch', problem: `mirror has an extra file: ${name}` };
    }
  }
  return { status: 'checked', problem: null };
}

async function compare(corpusDir) {
  const failures = [];

  // 1. The manifest must describe every bundle file, with matching hashes.
  const manifestFile = join(corpusDir, 'manifest.sha256');
  if (!existsSync(manifestFile)) {
    failures.push(`manifest.sha256 missing in ${corpusDir} (run --generate)`);
  } else {
    const manifest = readManifest(corpusDir);
    const actual = bundleFiles(corpusDir);
    for (const name of actual) {
      const expectedHash = manifest.get(name);
      if (!expectedHash) {
        failures.push(`manifest does not list ${name}`);
      } else if (sha256(readFileSync(join(corpusDir, name))) !== expectedHash) {
        failures.push(`manifest hash mismatch: ${name}`);
      }
    }
    for (const name of manifest.keys()) {
      if (!actual.includes(name)) {
        failures.push(`manifest lists a missing file: ${name}`);
      }
    }
  }

  // 2. The committed expected files must be what the TS scanner produces today.
  const files = sqlFiles(corpusDir);
  if (files.length === 0) {
    failures.push(`no .sql files in ${corpusDir}`);
  }
  let expectedMatches = 0;
  let totalStatements = 0;
  let matchedStatements = 0;
  let filesMatched = 0;

  const server = await AnalyzerServer.start(options.binary);
  try {
    for (const name of files) {
      const text = readFileSync(join(corpusDir, name), 'utf8');
      const expected = tsRanges(text);

      const expectedFile = join(corpusDir, expectedNameFor(name));
      if (!existsSync(expectedFile)) {
        failures.push(`${name}: missing ${expectedNameFor(name)} (run --generate)`);
      } else {
        const committed = readExpected(expectedFile);
        if (sameRanges(committed, expected)) {
          expectedMatches++;
        } else {
          failures.push(`${name}: ${expectedNameFor(name)} differs from the TS scanner (run --generate)`);
        }
      }

      let frame;
      try {
        frame = await server.call('analyzer.split', { text, dialect: options.dialect });
      } catch (error) {
        failures.push(`${name}: ${error.message}`);
        totalStatements += expected.length;
        continue;
      }
      if (!frame.ok) {
        failures.push(`${name}: analyzer.split failed: ${frame.error?.code ?? '?'} ${frame.error?.message ?? ''}`.trim());
        totalStatements += expected.length;
        continue;
      }
      const actual = (frame.result?.statements ?? []).map((statement) => statement.range);

      totalStatements += Math.max(expected.length, actual.length);
      for (let index = 0; index < Math.min(expected.length, actual.length); index++) {
        if (sameRange(expected[index], actual[index])) {
          matchedStatements++;
        }
      }

      if (sameRanges(expected, actual)) {
        filesMatched++;
        console.log(`ok    ${name} (${expected.length} statement${expected.length === 1 ? '' : 's'})`);
        continue;
      }

      failures.push(`${name}: statement ranges differ (TS ${expected.length}, Go ${actual.length})`);
      console.log(`FAIL  ${name} (TS ${expected.length}, Go ${actual.length})`);
      const firstDiff = expected.findIndex((range, index) => !sameRange(range, actual[index]));
      if (firstDiff >= 0 && actual[firstDiff]) {
        console.log(`    statement #${firstDiff + 1}: TS ${rangeText(expected[firstDiff])} vs Go ${rangeText(actual[firstDiff])}`);
        printContext(text, [expected[firstDiff], actual[firstDiff]]);
      } else {
        const extra = expected.length > actual.length ? expected.slice(actual.length) : actual.slice(expected.length);
        const owner = expected.length > actual.length ? 'TS' : 'Go';
        console.log(`    ${owner} has ${extra.length} unmatched statement(s): ${extra.map(rangeText).join(', ')}`);
        printContext(text, extra.length > 0 ? extra : [{ start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }]);
      }
    }
  } finally {
    await server.close();
  }

  // 3. The vendored copy must stay byte-identical to the canonical fixtures.
  const mirror = verifyMirror();
  if (mirror.problem) {
    failures.push(mirror.problem);
  }

  const rate = totalStatements === 0 ? 100 : (matchedStatements / totalStatements) * 100;
  console.log('');
  console.log(`corpus      ${corpusDir}`);
  console.log(`binary      ${options.binary}`);
  console.log(`dialect     ${options.dialect}`);
  console.log(`files       ${filesMatched}/${files.length} matched`);
  console.log(`statements  ${matchedStatements}/${totalStatements} matched (${rate.toFixed(2)}%)`);
  console.log(`expected    ${expectedMatches}/${files.length} match the TS scanner`);
  console.log(
    `mirror      ${
      mirror.status === 'skipped' ? 'not cross-checked (canonical corpus absent)' : mirror.problem ? 'MISMATCH' : 'byte-identical'
    }`,
  );

  if (failures.length > 0) {
    console.log('');
    for (const failure of failures) {
      console.log(`FAIL  ${failure}`);
    }
    console.log('');
    console.log('RESULT: FAIL');
    process.exitCode = 1;
    return;
  }

  console.log('');
  console.log('RESULT: PASS');
}

async function main() {
  if (options.mode === 'generate') {
    generate(options.corpus ? resolve(options.corpus) : CANONICAL_DIR);
    return;
  }
  if (options.mode === 'sync') {
    sync();
    return;
  }

  const corpusDir = options.corpus
    ? resolve(options.corpus)
    : existsSync(join(MIRROR_DIR, 'manifest.sha256'))
      ? MIRROR_DIR
      : CANONICAL_DIR;
  await compare(corpusDir);
}

main().catch((error) => {
  console.error(`compare-split: ${error.message}`);
  process.exitCode = 1;
});
