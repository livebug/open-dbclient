/**
 * Checks that the documentation still agrees with the manifest.
 *
 * Every claim below is something that had already gone wrong once: the README listed a connection
 * template that does not exist, named a settings key that is not contributed, told users to type a
 * command palette prefix that does not match the command category, and had a table-of-contents entry
 * pointing at a heading that had been renamed. None of those break the build, and all of them are
 * invisible until a user hits them.
 *
 * Runs as part of `npm test`. Exits non-zero and prints every problem it found.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8');

const readme = read('README.md');
const pkg = JSON.parse(read('package.json'));

// --- manifest strings that live in the nls bundles -------------------------------------------------

// The manifest holds `%key%` placeholders, which VS Code substitutes from `package.nls.json` (or its
// translation) before showing anything. Without doing the same here, every command label would read as
// `%cmd.runQuery%` and the checks below would report the whole palette as undocumented.
//
// The English bundle is used deliberately, whatever language the UI is in: the README is a document
// about the extension, the check has to be deterministic, and comparing against the source text is what
// keeps it independent of the reader's locale.
const readBundle = (file) => (existsSync(join(root, file)) ? JSON.parse(read(file)) : {});
const nls = readBundle('package.nls.json');
const nlsZh = readBundle('package.nls.zh-cn.json');

const localize = (value) =>
  typeof value === 'string'
    ? value.replace(/%([^%]+)%/g, (whole, key) => nls[key] ?? whole)
    : value;

const problems = [];
const check = (message) => console.log(`  ok  ${message}`);
const fail = (message) => {
  problems.push(message);
  console.log(`  FAIL ${message}`);
};

// A translated key that is missing, or a key nothing references any more, is invisible until a user in
// that language sees English (or a raw `%key%`) in the UI. Both are compared here.
const referencedKeys = new Set(
  [...read('package.json').matchAll(/%([A-Za-z0-9_.]+)%/g)].map((match) => match[1]),
);
const missingEnglish = [...referencedKeys].filter((key) => !(key in nls));
const missingChinese = [...referencedKeys].filter((key) => !(key in nlsZh));
const staleChinese = Object.keys(nlsZh).filter((key) => !referencedKeys.has(key));
if (missingEnglish.length > 0) {
  fail(`package.nls.json is missing keys used by the manifest: ${missingEnglish.join(', ')}`);
} else if (missingChinese.length > 0) {
  fail(`package.nls.zh-cn.json is missing keys: ${missingChinese.join(', ')}`);
} else if (staleChinese.length > 0) {
  fail(`package.nls.zh-cn.json has keys the manifest no longer uses: ${staleChinese.join(', ')}`);
} else {
  check(`${referencedKeys.size} manifest strings are in both nls bundles`);
}

// --- relative links -------------------------------------------------------------------------------

const relativeLinks = [...readme.matchAll(/\]\((?!https?:|#)([^)#]+)(?:#[^)]*)?\)/g)].map((m) => m[1]);
const brokenLinks = [...new Set(relativeLinks)].filter((target) => !existsSync(join(root, target)));
if (brokenLinks.length > 0) {
  fail(`README links to missing files: ${brokenLinks.join(', ')}`);
} else {
  check(`${new Set(relativeLinks).size} relative links resolve`);
}

// --- table of contents anchors --------------------------------------------------------------------

// GitHub's slug algorithm, near enough for the headings used here.
const slugify = (heading) =>
  heading
    .toLowerCase()
    .replace(/`/g, '')
    .replace(/[^\p{L}\p{N} -]/gu, '')
    .trim()
    .replace(/\s+/g, '-');

const slugs = new Set([...readme.matchAll(/^#{1,6}\s+(.+?)\s*$/gm)].map((m) => slugify(m[1])));
const anchors = [...new Set([...readme.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1]))];
const brokenAnchors = anchors.filter((a) => !slugs.has(a));
if (brokenAnchors.length > 0) {
  fail(`README anchors point at no heading: ${brokenAnchors.join(', ')}`);
} else {
  check(`${anchors.length} anchors resolve`);
}

// --- settings -------------------------------------------------------------------------------------

const configuration = pkg.contributes.configuration;
const properties = Object.assign(
  {},
  ...(Array.isArray(configuration) ? configuration : [configuration]).map((c) => c.properties ?? {}),
);

// Settings are documented in tables whose first cell is the key without the `open-dbclient.` prefix.
// A cell that names a template placeholder - `${table}`, `${namePatternLiteral}` - is never a setting, and
// saying so here is the difference between a helpful check and one that makes people rewrite their tables
// to get past it.
const documentedSettings = [
  ...new Set(
    [...readme.matchAll(/^\| `([^`]+)`\s+\|/gm)]
      .map((m) => m[1])
      .filter((key) => !key.includes('$')),
  ),
];
const unknownSettings = documentedSettings.filter((key) => !(`open-dbclient.${key}` in properties));
if (unknownSettings.length > 0) {
  fail(`README documents settings that are not contributed: ${unknownSettings.join(', ')}`);
} else {
  check(`${documentedSettings.length} documented settings exist`);
}

// --- command palette labels -----------------------------------------------------------------------

const paletteLabels = new Set(
  pkg.contributes.commands.map((c) => {
    const title = localize(c.title);
    return c.category ? `${c.category}: ${title}` : title;
  }),
);
const referencedCommands = [
  ...new Set([...readme.matchAll(/\*\*([^*:]+: [^*]+)\*\*/g)].map((m) => m[1].trim())),
].filter((label) => label.startsWith('DB Client:'));
const unknownCommands = referencedCommands.filter((label) => !paletteLabels.has(label));
if (unknownCommands.length > 0) {
  fail(`README shows command palette labels that do not exist: ${unknownCommands.join(' | ')}`);
} else {
  check(`${referencedCommands.length} command palette labels exist`);
}

// --- keybindings and views ------------------------------------------------------------------------

const undocumentedKeybindings = pkg.contributes.keybindings
  .map((k) => pkg.contributes.commands.find((c) => c.command === k.command)?.title)
  .map(localize)
  .filter((title) => title !== undefined && !readme.includes(title));
if (undocumentedKeybindings.length > 0) {
  fail(`keybound commands are not documented: ${undocumentedKeybindings.join(', ')}`);
} else {
  check(`${pkg.contributes.keybindings.length} keybindings are documented`);
}

const undocumentedViews = pkg.contributes.views['open-dbclient']
  .map((v) => localize(v.name))
  .filter((name) => !readme.includes(name));
if (undocumentedViews.length > 0) {
  fail(`views are not mentioned in the README: ${undocumentedViews.join(', ')}`);
} else {
  check(`${pkg.contributes.views['open-dbclient'].length} views are mentioned`);
}

// --- contributed commands ----------------------------------------------------------------

// A command the manifest contributes but nothing registers is a button or a palette entry that answers with
// "command not found" - invisible in every other way, since nothing fails until somebody clicks it. That is
// how the connections view's refresh button shipped. The manifest holds ids while the code holds
// `Commands.<key>`, so the ids are mapped back through the constants and then looked for at a registration
// call site.
const commandIds = new Map(
  [...read('src', 'constants.ts').matchAll(/^\s+(\w+):\s*`\$\{EXTENSION_ID\}\.([^`]+)`/gm)].map(
    ([, key, id]) => [`open-dbclient.${id}`, key],
  ),
);
const sourceText = readdirSync(join(root, 'src'), { recursive: true })
  .filter((entry) => typeof entry === 'string' && entry.endsWith('.ts'))
  .map((entry) => read('src', entry))
  .join('\n');
const registeredKeys = new Set();
const registeredIds = new Set();
// Counted as well as collected: `registerCommand` throws when an id is already taken, and that throw
// aborts the rest of `activate` - which is how one duplicate registration (refreshAll) shipped a build
// where no driver jar was ever handed to the bridge. A missing handler is loud at click time; a
// duplicate one is loud at startup and silently takes everything after it down.
const registrationCounts = new Map();
for (const [, key, literal] of sourceText.matchAll(
  /\bregister(?:Command)?\(\s*(?:Commands\.([A-Za-z0-9_]+)|'([^']+)')/g,
)) {
  const id = key !== undefined ? `Commands.${key}` : literal;
  registrationCounts.set(id, (registrationCounts.get(id) ?? 0) + 1);
  if (key !== undefined) {
    registeredKeys.add(key);
  } else {
    registeredIds.add(literal);
  }
}
const duplicateRegistrations = [...registrationCounts]
  .filter(([, count]) => count > 1)
  .map(([id]) => id);
if (duplicateRegistrations.length > 0) {
  fail(
    `commands registered more than once, so activation fails at the first duplicate: ${duplicateRegistrations.join(', ')}`,
  );
} else {
  check('no command is registered twice');
}
const unregisteredCommands = (pkg.contributes.commands ?? [])
  .map((entry) => entry.command)
  .filter((id) => {
    if (registeredIds.has(id)) {
      return false;
    }
    const key = commandIds.get(id);
    return key === undefined || !registeredKeys.has(key);
  });
if (unregisteredCommands.length > 0) {
  fail(
    `contributed commands have no handler, so clicking them reports "command not found": ${unregisteredCommands.join(', ')}`,
  );
} else {
  check(`${pkg.contributes.commands.length} contributed commands have a handler`);
}

// --- changelog ------------------------------------------------------------------------------------

// Only checked when a CHANGELOG exists, since it is what the release workflow publishes as notes.
if (existsSync(join(root, 'CHANGELOG.md'))) {
  const changelog = read('CHANGELOG.md');
  const heading = new RegExp(`^##\\s*\\[${pkg.version.replace(/\./g, '\\.')}\\]`, 'm');
  if (heading.test(changelog)) {
    check(`CHANGELOG has a section for ${pkg.version}`);
  } else {
    fail(`CHANGELOG has no section for the current version ${pkg.version}`);
  }
}

// --- template placeholders ---------------------------------------------------

// Every placeholder a template may use has to be in the README, because the README is where somebody looks
// to find out what they may write. The lists live in the code, so this is the one thing that keeps a new
// placeholder from being usable and undocumented - which is how a feature nobody can find gets shipped.
const { ACTION_PLACEHOLDERS } = await import('../src/sql/actionTemplate.ts');
const { METADATA_QUERY_PLACEHOLDERS } = await import('../src/sql/metadataQueries.ts');

for (const [where, placeholders] of [
  ['actions and ddl.queries', ACTION_PLACEHOLDERS],
  ['metadata.queries', METADATA_QUERY_PLACEHOLDERS],
]) {
  const missing = placeholders.filter((placeholder) => !readme.includes(placeholder));
  if (missing.length > 0) {
    fail(`README does not document the ${where} placeholder(s): ${missing.join(', ')}`);
  } else {
    check(`${placeholders.length} ${where} placeholder(s) are documented`);
  }
}

// --- defaults that exist in two places ------------------------------------------------------------

// A default written both in the manifest and in the code is a value that will eventually disagree
// with itself, and the symptom is behaviour that depends on whether the user happened to set the
// setting explicitly. Compared here rather than left to a comment asking people to keep them in sync.
const { DEFAULT_VARIABLE_PATTERN } = await import('../src/features/variables/variables.ts');

// Every webview bundle has to be built and shipped, so a new one that nobody added to the build
// script or to the ignore list is worth catching here rather than as a blank panel.
const webviewEntries = [
  ...(await import('node:fs')).readdirSync(join(root, 'media'), { withFileTypes: true }),
]
  .filter((entry) => entry.isDirectory() && existsSync(join(root, 'media', entry.name, 'main.ts')))
  .map((entry) => `media/${entry.name}/main.js`);
const esbuildSource = read('esbuild.mjs');
const gitignore = read('.gitignore');
const missingFromBuild = webviewEntries.filter((outfile) => !esbuildSource.includes(outfile));
if (missingFromBuild.length > 0) {
  fail(`webview bundles are not built: ${missingFromBuild.join(', ')}`);
} else {
  check(`${webviewEntries.length} webview bundles are wired into the build`);
}
const unignored = webviewEntries.filter((outfile) => !gitignore.includes(outfile));
if (unignored.length > 0) {
  fail(`generated bundles are not gitignored: ${unignored.join(', ')}`);
} else {
  check('generated webview bundles are gitignored');
}
const declaredPattern = properties['open-dbclient.variables.pattern']?.default;
if (declaredPattern === DEFAULT_VARIABLE_PATTERN) {
  check('the variable pattern default matches the code');
} else {
  fail(
    `the variable pattern default differs: package.json has ${JSON.stringify(declaredPattern)}, ` +
      `src/features/variables/variables.ts has ${JSON.stringify(DEFAULT_VARIABLE_PATTERN)}`,
  );
}

// --- stale version numbers ------------------------------------------------------------------------

// An install command or a build output path that names a concrete release is wrong the moment the
// next one ships, and nothing about reading it later suggests it is out of date. Only the current
// version may appear in a `open-dbclient-<version>.vsix` path.
const vsixVersions = [...readme.matchAll(/open-dbclient-(\d+\.\d+\.\d+)\.vsix/g)].map((m) => m[1]);
const stale = vsixVersions.filter((version) => version !== pkg.version);
if (stale.length > 0) {
  fail(
    `README names a VSIX from another release: ${[...new Set(stale)].join(', ')} ` +
      `(current is ${pkg.version}); use <版本> instead`,
  );
} else {
  check('no stale VSIX versions in the README');
}

// --- lockfile portability -------------------------------------------------------------------------

// `resolved` records the URL a tarball came from, and npm fetches it verbatim unless it is the default
// registry - in which case the user's configured registry takes over. A lockfile pinned to a mirror
// therefore fails for anyone whose network only reaches a different one, which is exactly the
// situation on an internal network.
const lockfile = read('package-lock.json');
const hosts = [...new Set([...lockfile.matchAll(/"resolved":\s*"https?:\/\/([^/"]+)/g)].map((m) => m[1]))];
const foreignHosts = hosts.filter((host) => host !== 'registry.npmjs.org');
if (foreignHosts.length > 0) {
  fail(
    `package-lock.json resolves packages from ${foreignHosts.join(', ')} instead of registry.npmjs.org. ` +
      'That pins installs to one mirror and breaks on any network that reaches a different one.',
  );
} else {
  check(`all lockfile URLs use the default registry (${hosts.length} host)`);
}

// --- result ---------------------------------------------------------------------------------------

if (problems.length > 0) {
  console.error(`\n[docs] ${problems.length} problem(s) found`);
  process.exit(1);
}
console.log('[docs] documentation matches the manifest');
