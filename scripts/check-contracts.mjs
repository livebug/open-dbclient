#!/usr/bin/env node
/**
 * Keeps the hand-written copies of the wire protocols from drifting apart.
 *
 * The bridge protocol is restated in three places - the TypeScript bindings, the Java constants and
 * the end-to-end script - and the analyzer protocol in two: the TypeScript client and the design
 * note. None of those copies is generated, because each one carries something the others cannot
 * (typed payload interfaces, Java Javadoc, real requests). What can be checked is that they name the
 * same things.
 *
 * Run: node scripts/check-contracts.mjs
 * Wired into `npm run checks`, therefore into `npm test` and CI.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Paths the contract is checked against.
 *
 * These are the only places a directory reorganisation has to touch: everything else is derived from
 * the files themselves.
 */
const PATHS = {
  bridgeContract: join(root, 'contracts', 'bridge.json'),
  analyzerContract: join(root, 'contracts', 'analyzer.json'),
  tsProtocol: join(root, 'src', 'bridge', 'protocol.ts'),
  analyzerProtocol: join(root, 'src', 'analyzer', 'protocol.ts'),
  javaProtocol: join(root, 'bridge', 'src', 'main', 'java', 'com', 'opendbclient', 'bridge', 'rpc', 'Protocol.java'),
  javaHandlers: join(root, 'bridge', 'src', 'main', 'java', 'com', 'opendbclient', 'bridge', 'handler'),
  smokeTest: join(root, 'scripts', 'smoke-test.mjs'),
  analyzerDoc: join(root, 'docs', 'sql-analyzer.md'),
};

const problems = [];
let checks = 0;

function ok(label, detail) {
  checks++;
  console.log(`  ok   ${label}${detail ? ` (${detail})` : ''}`);
}

function fail(label, detail) {
  problems.push({ label, detail });
  console.log(`  FAIL ${label}${detail ? `: ${detail}` : ''}`);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function read(file) {
  return readFileSync(file, 'utf8');
}

/** Compares a set against the contract, reporting both directions. */
function sameSet(label, actual, expected) {
  const a = new Set(actual);
  const e = new Set(expected);
  const missing = [...e].filter((value) => !a.has(value)).sort();
  const extra = [...a].filter((value) => !e.has(value)).sort();
  if (missing.length === 0 && extra.length === 0) {
    ok(label, `${expected.length}`);
    return true;
  }
  const parts = [];
  if (missing.length > 0) {
    parts.push(`in the contract but missing here: ${missing.join(', ')}`);
  }
  if (extra.length > 0) {
    parts.push(`here but not in the contract: ${extra.join(', ')}`);
  }
  fail(label, parts.join('; '));
  return false;
}

function duplicates(label, values) {
  const seen = new Set();
  const repeated = new Set();
  for (const value of values) {
    if (seen.has(value)) {
      repeated.add(value);
    }
    seen.add(value);
  }
  if (repeated.size > 0) {
    fail(label, `duplicate value(s): ${[...repeated].join(', ')}`);
  } else {
    ok(label);
  }
}

/** Validates the shape every contract file must have before its contents are compared. */
function validateContract(label, contract) {
  const methods = contract.methods ?? [];
  if (!contract.protocol || typeof contract.protocol !== 'string') {
    fail(`${label}: protocol name`);
  }
  if (!Number.isInteger(contract.version)) {
    fail(`${label}: version must be an integer`);
  }
  const names = methods.map((method) => method.name);
  duplicates(`${label}: method names are unique`, names);
  for (const method of methods) {
    if (method.direction !== 'client->server' && method.direction !== 'server->client') {
      fail(`${label}: method '${method.name}' has an invalid direction`);
    }
  }
  checks++;
}

function javaConstants(source) {
  const constants = new Map();
  const duplicatesInFile = [];
  for (const match of source.matchAll(/public\s+static\s+final\s+String\s+([A-Z0-9_]+)\s*=\s*"([^"]*)";/g)) {
    const [, constant, value] = match;
    if (constants.has(constant)) {
      duplicatesInFile.push(constant);
    }
    constants.set(constant, value);
  }
  return { constants, duplicatesInFile };
}

function handlerRegistrations(source) {
  return [...source.matchAll(/register\(\s*Protocol\.([A-Z0-9_]+)/g)].map((match) => match[1]);
}

async function main() {
  console.log('[contracts] checking the copies of the bridge and analyzer protocols');

  const bridge = readJson(PATHS.bridgeContract);
  const analyzer = readJson(PATHS.analyzerContract);
  validateContract('bridge.json', bridge);
  validateContract('analyzer.json', analyzer);

  const tsSource = read(PATHS.tsProtocol);
  const ts = await import(pathToFileURL(PATHS.tsProtocol).href);
  const tsMethods = Object.values(ts.Methods ?? {});
  const tsEvents = Object.values(ts.Events ?? {});
  const tsCodes = Object.values(ts.ErrorCodes ?? {});

  duplicates('bridge: TypeScript Methods have no duplicates', tsMethods);
  duplicates('bridge: TypeScript Events have no duplicates', tsEvents);
  duplicates('bridge: TypeScript ErrorCodes have no duplicates', tsCodes);

  sameSet('bridge: TypeScript Methods match the contract', tsMethods, bridge.methods.map((method) => method.name));
  sameSet('bridge: TypeScript Events match the contract', tsEvents, bridge.events.map((event) => event.name));
  sameSet('bridge: TypeScript ErrorCodes match the contract', Object.values(ts.ErrorCodes ?? {}), bridge.errorCodes.map((entry) => entry.code));

  const { constants, duplicatesInFile } = javaConstants(read(PATHS.javaProtocol));
  if (duplicatesInFile.length > 0) {
    fail('bridge: Java Protocol has no duplicate constants', duplicatesInFile.join(', '));
  } else {
    ok('bridge: Java Protocol has no duplicate constants');
  }

  const javaMethods = [];
  const javaEvents = [];
  const javaCodes = [];
  for (const [constant, value] of constants) {
    if (constant.startsWith('EVENT_')) {
      javaEvents.push(value);
    } else if (constant.startsWith('ERROR_')) {
      javaCodes.push(value);
    } else if (/^(SYSTEM|DRIVER|CONNECTION|METADATA|QUERY|HEALTH)_/.test(constant)) {
      javaMethods.push(value);
    } else {
      fail('bridge: every Java Protocol constant belongs to a known group', constant);
    }
  }

  sameSet('bridge: Java methods match the contract', javaMethods, bridge.methods.map((method) => method.name));
  sameSet('bridge: Java events match the contract', javaEvents, bridge.events.map((event) => event.name));
  sameSet('bridge: Java error codes match the contract', javaCodes, bridge.errorCodes.map((entry) => entry.code));

  // Registered handlers must be exactly the contract's methods: a handler the contract does not name
  // is unreachable from a typed client, and a contract method without a handler fails at runtime.
  const registrations = [];
  for (const file of readdirSync(PATHS.javaHandlers).filter((name) => name.endsWith('.java'))) {
    for (const constant of handlerRegistrations(read(join(PATHS.javaHandlers, file)))) {
      const value = constants.get(constant);
      if (value === undefined) {
        fail(`bridge: ${relative(root, join(PATHS.javaHandlers, file))} registers unknown constant ${constant}`);
      } else {
        registrations.push(value);
      }
    }
  }
  sameSet('bridge: every contract method has a Java handler', registrations, bridge.methods.map((method) => method.name));

  // The smoke test is the third hand-written copy. It exercises a subset, so only unknown methods
  // are an error - a contract method it does not call yet is normal.
  const smoke = read(PATHS.smokeTest);
  const called = [...smoke.matchAll(/\.call\(\s*'([^']+)'/g)].map((match) => match[1]);
  const unknown = [...new Set(called)].filter((name) => !bridge.methods.some((method) => method.name === name));
  if (unknown.length > 0) {
    fail('bridge: smoke-test.mjs only calls contracted methods', unknown.join(', '));
  } else {
    ok('bridge: smoke-test.mjs only calls contracted methods', `${new Set(called).size} distinct`);
  }

  for (const schema of bridge.schemas ?? []) {
    const declared = new RegExp(`export\\s+(?:interface|type)\\s+${schema}\\b`).test(tsSource);
    if (!declared) {
      fail(`bridge: schema '${schema}' is exported by protocol.ts`);
    }
  }
  ok('bridge: every contract schema is exported by protocol.ts', `${(bridge.schemas ?? []).length}`);

  // The analyzer contract has two consumers: the TypeScript client and the Go `--mode serve` server.
  // Only the TypeScript half can be read from here; the Go half is checked by that repository's own
  // `serve/contract.go`, and this file cannot see it.
  const analyzerTs = await import(pathToFileURL(PATHS.analyzerProtocol).href);
  const analyzerMethods = Object.values(analyzerTs.Methods ?? {});
  const analyzerEvents = Object.values(analyzerTs.Events ?? {});
  const analyzerCodes = Object.values(analyzerTs.ErrorCodes ?? {});

  duplicates('analyzer: TypeScript Methods have no duplicates', analyzerMethods);
  duplicates('analyzer: TypeScript Events have no duplicates', analyzerEvents);
  duplicates('analyzer: TypeScript ErrorCodes have no duplicates', analyzerCodes);

  sameSet('analyzer: TypeScript Methods match the contract', analyzerMethods, analyzer.methods.map((method) => method.name));
  sameSet('analyzer: TypeScript Events match the contract', analyzerEvents, analyzer.events.map((event) => event.name));
  sameSet('analyzer: TypeScript ErrorCodes match the contract', analyzerCodes, analyzer.errorCodes.map((entry) => entry.code));

  // The analyzer has no implementation on the Go side yet, so the document is the other copy. This check
  // keeps the specification and the design note from drifting before there is code to fail against.
  const doc = read(PATHS.analyzerDoc);
  const unmentioned = [];
  for (const method of analyzer.methods) {
    const name = method.name;
    const shorthand = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name;
    if (!doc.includes(`\`${name}\``) && !doc.includes(`\`${shorthand}\``)) {
      unmentioned.push(name);
    }
  }
  for (const event of analyzer.events) {
    if (!doc.includes(`\`${event.name}\``)) {
      unmentioned.push(event.name);
    }
  }
  for (const error of analyzer.errorCodes) {
    if (!doc.includes(`\`${error.code}\``)) {
      unmentioned.push(error.code);
    }
  }
  if (unmentioned.length > 0) {
    fail('analyzer: docs/sql-analyzer.md mentions every method, event and error code', unmentioned.join(', '));
  } else {
    ok('analyzer: docs/sql-analyzer.md mentions every method, event and error code');
  }

  if (problems.length > 0) {
    console.error(`\n[contracts] ${problems.length} check(s) failed. The copies have drifted apart.`);
    console.error('[contracts] Update contracts/*.json and every copy together; see contracts/README.md.');
    process.exit(1);
  }
  console.log(`\n[contracts] ${checks} checks passed; the copies agree`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
