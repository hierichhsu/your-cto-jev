// Seeded fuzz for the parsers the hooks run on untrusted text: none throws, the same input gives the same result, and one
// cheap structural property per target. Replay a failure with FUZZ_SEED=<seed>; the message names the iteration.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { parseTasks } from './flow.js';
import { SIGNOFF_DOCS, powershellHitsSignoffDoc, reviewLineCount, reviewPaths, shellWritesSignoffDoc, signoffDoc } from './signoff.js';
import { shellWrites } from './shellwrites.js';
import { tickedItems } from './turn.js';

const ITERATIONS = 3000;
const DEFAULT_SEED = 20261207;
const env = Number(process.env.FUZZ_SEED);
const SEED = process.env.FUZZ_SEED && Number.isInteger(env) ? env >>> 0 : DEFAULT_SEED;
const ROOT = process.cwd(); // read-only: signoffDoc and shellWritesSignoffDoc only look at paths under it

// mulberry32: a small 32-bit PRNG, the same sequence on every Node version.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rng = () => number;
// Each iteration gets its own stream from (seed, test, iteration), so a single iteration replays without the others.
const rngAt = (salt: number, i: number): Rng => mulberry32((SEED ^ Math.imul(salt, 0x85ebca6b) ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0);
const int = (r: Rng, n: number) => Math.floor(r() * n);
const chance = (r: Rng, p: number) => r() < p;
function pick<T>(r: Rng, xs: readonly T[]): T { return xs[int(r, xs.length)]; }

// ---- generators: realistic fragments mixed with noise ----

const SHELL_PIECES = [
  'sed -i', "sed -i 's/a/b/g'", 'sed -n "1,3p"', 'perl -pi -e', 'perl -i -pe', 'tee', 'tee -a', 'cp -r', 'cp', 'mv', 'mv -f',
  'rm', 'rm -rf', 'git apply', 'git checkout --', 'git restore', 'git rm --cached', 'git add', 'git diff', 'git log --',
  'patch -p1 <', 'prettier --write', 'npx biome check --write', 'eslint --fix', 'ruff format', 'gofmt -w', 'black',
  'echo', 'cat', 'grep "mv x"', 'docker build --rm .', 'node -e "1"', 'sudo', 'xargs', 'command', 'FOO=1',
  'cd docs/cto_jev/features/x', 'cd "C:/Users/Eric Hsu"', 'cd ..', '2>&1', '>&2', '2>/dev/null', '>', '>>', '> ', '>"',
  "> ''", '>&', '<<EOF', "<<'EOF'", 'EOF', '|', '||', '&&', ';', '&', '#', '(', ')', '$(', '`', '"', "'", '\\', '\n', '\r\n',
  '\t', '\u00a0', '中文', '🙂', '\u202e', '"a b.md"', "'CONCEPT.md'", 'CONCEPT.md', 'docs/cto_jev/features/x/TASKS.md',
  'C:\\Users\\Eric Hsu\\a b.md', 'C:/Users/Eric Hsu/x.md', '/c/Users/Eric Hsu/CONCEPT.md', 'src/shellwrites.ts', '.', '..',
  '*.md', '$HOME', '-', '--', '-i', '/dev/null', '::$DATA', '~', 'Get-Content', 'Set-Content', 'Out-File', 'Join-Path',
  '$env:X', 'Remove-Item', 'docs/cto_jev', 'docs\\cto_jev\\features\\x\\', 'concept.md', '[IO.File]::WriteAllText(',
  'cp CONCEPT.md', 'cp a.md docs/cto_jev/features/x/', 'cd docs/cto_jev/features/x && cp a.md .',
];
const NOISE = ["'", '"', '\\', '`', '$', ';', '|', '&', '<', '>', '(', ')', '[', ']', '{', '}', '*', '?', '#', '!', '~',
  '%', '^', '=', ' ', '\t', '\r', '\n', '中', 'é', '🙂', '/', ':', '.', '-', '\u00a0', '\u202e', '\u0000', '\ufeff'];

function genShell(r: Rng): string {
  let s = '';
  for (let k = 0, n = 1 + int(r, 12); k < n; k++) {
    s += pick(r, SHELL_PIECES) + pick(r, [' ', ' ', ' ', '', '  ', '\t', '\n']);
    if (chance(r, 0.15)) s += pick(r, NOISE);
  }
  return s;
}

const PATH_PIECES = [
  'docs', 'cto_jev', 'docs/cto_jev', 'docs/cto_jev/features/x', 'features', 'x', 'CONCEPT.md', 'concept.MD', 'Product.md',
  'ARCHITECTURE.md', 'ARCHIT~1.MD', 'CONCEPT.md::$DATA', 'SPEC.md', 'TASKS.md', '..', '.', '', '*', '*.md', '$HOME', 'C:',
  'c:', '中文', '\u202e', '%2e%2e', ' ', 'CONCEPT.md:', ':x', 'a, b', 'a b', '"q.md"', "'q.md'", '\u0000', 'x.md',
];
function genPath(r: Rng): string {
  let s = pick(r, ['', '', '/', '\\', 'C:\\', '/c/', 'D:/Github/your-cto-jev/', './', '../', '//?/']);
  for (let k = 0, n = int(r, 6); k < n; k++) s += pick(r, PATH_PIECES) + pick(r, ['/', '\\', '/', '']);
  return s;
}

const RAW_LINES = ['', '   ', 'prose line', '# heading', '```', '~~~', '```md', '  ```', '> quote', '- item without box',
  '* [x', '- [x] ', '中文段落', '|a|b|', '\t', '  - [ ] nested box'];
const INDENTS = ['', '', '  ', '    ', '      ', '\t', ' ', '        ', '\u3000'];
const BOXES = ['- [ ]', '- [x]', '- [X]', '* [ ]', '+ [x]', '-[x]', '- [?]', '- []', '1. [ ]', '- [ ]  ', '- [x]\t'];
const IDS = ['A-1', 'PLAT-25', 'PROOF-1.2', 'FLOW-69', 'x-1', '1-2', 'P-0.1', 'Q-3.4.5', 'A1', 'B-', 'ID-1 ', 'TSK-1.1',
  '中-1', 'A-1.', 'AB-0', 'Z-99999999999999999999'];
const TEXTS = ['做事', 'ship the 中文 thing', 'fix `code` span', 'a `unclosed span', '**bold** [link](http://x)', '🙂 emoji',
  '', '驗收: 不是任務', '(((', ')))', '\u00a0nbsp', 'trailing  ', 'x ] y', '[ ] inner', '`(seq)` quoted'];
const TAGS = [' (files: a.ts, `b c.ts`)', ' (files: src/x.ts，docs/y.md)', ' (files: -)', ' (files: a', ' (files: `a (b).ts`)',
  ' (files: )', ' (after: A-1, B-2)', ' (after: A-1 (x)', ' (after: `A-1`)', ' (after: )', ' (P1)', ' (P9)', ' (P2) (seq)',
  ' (seq)', ' `(seq)`', ' (files: ' + 'x'.repeat(50) + ')', ' (after: ' + '('.repeat(20) + ')', ' ((files: a))',
  ' (files: ")', ' (files: a,, ,b)', ' (files: `unclosed'];
const ACCEPT_LINES = ['  驗收: npm test', '\t驗收：`node --test x.js`', '  accept: npm run build && node --test dist/a.js', '  ACCEPT :  ',
  '    accept：C:\\x\\y.exe', '  manual: look @ page', '驗收: no indent', '  accept: `` ` ``', '  驗收: "quoted" \'x\''];
const FENCES = ['```', '~~~', '````', '  ```md'];

function genTaskLine(r: Rng): string {
  if (chance(r, 0.15)) return pick(r, RAW_LINES);
  let s = `${pick(r, INDENTS)}${pick(r, BOXES)} ${pick(r, IDS)}${pick(r, [' ', '', '  '])}${pick(r, TEXTS)}`;
  for (let k = 0, n = int(r, 4); k < n; k++) s += pick(r, TAGS);
  return s;
}

function genTasks(r: Rng): string {
  const lines: string[] = [];
  for (let k = 0, n = 1 + int(r, 14); k < n; k++) {
    lines.push(chance(r, 0.2) ? pick(r, ACCEPT_LINES) : genTaskLine(r));
    if (chance(r, 0.1)) lines.push(pick(r, FENCES));
  }
  return lines.join(pick(r, ['\n', '\r\n']));
}

function genTasksInput(r: Rng) {
  return { text: genTasks(r), feature: pick(r, ['platform', '', 'a b', 'proof']), file: pick(r, ['docs/cto_jev/features/platform/TASKS.md', 'TASKS.md', '']) };
}

const DIFF_FILES = ['docs/cto_jev/features/platform/TASKS.md', 'docs/cto_jev/features/proof/TASKS.md', 'README.md',
  'docs/a b/中文.md', 'CHANGELOG.md', 'src/x.ts', 'docs/cto_jev/features/x/REVIEW.md', 'dir/+++ odd.md'];
function genDiffLine(r: Rng): string {
  const prefix = pick(r, ['+', '+', '-', ' ', '\\', '', '++', '--']);
  return prefix + (chance(r, 0.6) ? genTaskLine(r) : pick(r, ['', 'prose', '```', '驗收: x', '  - [ ] nested', '+++ fake', '--- fake', '++ plain']));
}
function genDiff(r: Rng) {
  const texts: Record<string, string> = {};
  const lines: string[] = [];
  for (let k = 0, n = 1 + int(r, 3); k < n; k++) {
    const f = pick(r, DIFF_FILES);
    lines.push(`diff --git a/${f} b/${f}`, `--- ${chance(r, 0.1) ? '/dev/null' : `a/${f}`}`,
      `+++ ${pick(r, [`b/${f}`, `b/${f}`, f, '/dev/null'])}`, '@@ -1,4 +1,4 @@');
    if (chance(r, 0.7)) texts[f] = genTasks(r);
    for (let j = 0, m = int(r, 12); j < m; j++) lines.push(genDiffLine(r));
  }
  return { diff: lines.join(pick(r, ['\n', '\r\n'])), texts };
}

const REVIEW_LINES = ['Review: a.md, b.md', 'Review：`docs/cto_jev/features/x/CONCEPT.md`', '**Review:** CONCEPT.md', '> Review: ',
  '- Review:', 'review: x,y，z', 'Review:*`a`*', 'Review: "q.md"', 'prose', '```', '中文 Review: 中.md', '\r', 'Review: , , ,',
  '  Review:   spaced path  '];
function genReview(r: Rng): string {
  const lines: string[] = [];
  for (let k = 0, n = int(r, 9); k < n; k++) lines.push(chance(r, 0.3) ? `Review: ${genPath(r)}` : pick(r, REVIEW_LINES));
  return lines.join(pick(r, ['\n', '\r\n']));
}

// ---- runner: no throw, same result twice, then the target's own property ----

interface Spec<I, O> {
  salt: number;
  gen: (r: Rng) => I;
  run: (input: I) => O;
  check?: (input: I, out: O) => string | undefined; // a message when the structural property fails
}

const show = (x: unknown) => { const s = JSON.stringify(x) ?? String(x); return s.length > 1500 ? `${s.slice(0, 1500)}...` : s; };

function bad(where: string, input: unknown, why: string): never {
  assert.fail(`${where}\n${why}\ninput: ${show(input)}`);
}

function fuzz<I, O>(t: TestContext, spec: Spec<I, O>): void {
  for (let i = 0; i < ITERATIONS; i++) {
    const input = spec.gen(rngAt(spec.salt, i));
    const where = `FUZZ_SEED=${SEED} iteration=${i} (replay with the same FUZZ_SEED)`;
    let out: O;
    let again: O;
    try { out = spec.run(input); } catch (e) { bad(where, input, `threw: ${(e as Error).stack ?? String(e)}`); }
    try { again = spec.run(input); } catch (e) { bad(where, input, `threw on second call: ${(e as Error).stack ?? String(e)}`); }
    if (!isDeepStrictEqual(again, out)) bad(where, input, `second call differs: ${show(again)} vs ${show(out)}`);
    const why = spec.check?.(input, out);
    if (why) bad(where, input, why);
  }
  t.diagnostic(`seed ${SEED}, ${ITERATIONS} iterations`);
}

// ---- targets ----

test('fuzz shellWrites: no throw, same result twice', (t) => fuzz(t, { salt: 1, gen: genShell, run: shellWrites }));

// Known: a quoted empty target (`> ''`, `tee ""`) comes back as "" (clean() strips both quotes); FLOW-70 fixes it.
test('fuzz shellWrites: every path a non-empty string', { todo: 'output: shellWrites returns "" for `> \'\'` and `tee ""` (empty quoted target), FLOW-70' }, (t) => fuzz(t, {
  salt: 1,
  gen: genShell,
  run: shellWrites,
  check: (_, out) => (out.every((f) => typeof f === 'string' && f.length > 0) ? undefined : `empty path in ${show(out)}`),
}));

test('fuzz parseTasks: no throw, same result twice, every task has a non-empty id', (t) => fuzz(t, {
  salt: 2,
  gen: genTasksInput,
  run: ({ text, feature, file }) => parseTasks(text, feature, file),
  check: (_, out) => (out.every((task) => task.id.length > 0) ? undefined : 'task with empty id'),
}));

test('fuzz tickedItems: no throw, same result twice, every item file is in the diff', (t) => fuzz(t, {
  salt: 3,
  gen: genDiff,
  run: ({ diff, texts }) => tickedItems(diff, (f) => (Object.hasOwn(texts, f) ? texts[f] : undefined)),
  check: ({ diff }, out) => {
    const headers = new Set(diff.split(/\r?\n/).filter((l) => l.startsWith('+++ ')).map((l) => l.slice(4).replace(/^b\//, '')));
    return out.every((item) => headers.has(item.file)) ? undefined : `item file not in diff: ${show(out.map((x) => x.file))}`;
  },
}));

const genReviewInput = (r: Rng) => ({ message: genReview(r) });
test('fuzz reviewPaths/reviewLineCount: no throw, same result twice, paths trimmed and non-empty', (t) => fuzz(t, {
  salt: 4,
  gen: genReviewInput,
  run: ({ message }) => ({ paths: reviewPaths(message), lines: reviewLineCount(message) }),
  check: (_, out) => (out.paths.every((p) => p.length > 0 && p === p.trim()) && out.lines >= 0 ? undefined : `bad paths ${show(out.paths)}`),
}));

test('fuzz signoffDoc: no throw, same result twice, a hit is a sign-off doc under docs/cto_jev', (t) => fuzz(t, {
  salt: 5,
  gen: (r) => ({ cwd: genPath(r), p: genPath(r) }),
  run: ({ cwd, p }) => signoffDoc(ROOT, cwd, p),
  check: (_, rel) => {
    if (rel === undefined) return undefined;
    const name = rel.split('/').pop()!.toLowerCase();
    const ok = rel.toLowerCase().startsWith('docs/cto_jev/') && SIGNOFF_DOCS.some((d) => d.toLowerCase() === name);
    return ok ? undefined : `not a sign-off doc under docs/cto_jev: ${rel}`;
  },
}));

test('fuzz powershellHitsSignoffDoc: no throw, same result twice, no doc name and no glob or variable means false', (t) => fuzz(t, {
  salt: 6,
  gen: (r) => ({ cwd: genPath(r), command: genShell(r) }),
  run: ({ cwd, command }) => powershellHitsSignoffDoc(ROOT, cwd, command),
  check: ({ command }, out) => {
    const cmd = command.replace(/\\/g, '/');
    const plain = !/\b(?:concept|product|architecture)\.md\b/i.test(cmd) && !/[*?$[]/.test(cmd);
    return out && plain ? `true for a command naming no sign-off doc: ${show(command)}` : undefined;
  },
}));

test('fuzz shellWritesSignoffDoc: no throw, same result twice, only unknown targets ("?") never block', (t) => fuzz(t, {
  salt: 7,
  gen: (r) => ({
    cwd: genPath(r),
    paths: Array.from({ length: int(r, 5) }, () => (chance(r, 0.2) ? '?' : genPath(r))),
    command: genShell(r),
  }),
  run: ({ cwd, paths, command }) => shellWritesSignoffDoc(ROOT, cwd, paths, command),
  check: ({ paths }, out) => (out && paths.every((p) => p === '?') ? `true for unknown targets only: ${show(paths)}` : undefined),
}));
