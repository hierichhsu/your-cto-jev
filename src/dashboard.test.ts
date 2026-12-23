import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadBrain, saveKeeping } from './brain.js';
import { AGENT_MARKERS, dashboardData, dashboardDone, dashboardSign, shotsDir } from './dashboard.js';
import { signDocs } from './hooks.js';
import { docHash } from './signoff.js';

process.env.APPDATA = mkdtempSync(join(tmpdir(), 'cto-home-')); // never read the user's real keys and prefs
// never read the developer's git config (a global core.hooksPath or commit.gpgsign breaks the temp repos)
process.env.GIT_CONFIG_GLOBAL = join(mkdtempSync(join(tmpdir(), 'cto-gitconfig-')), 'gitconfig');
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.CTO_LANG = 'en';

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' });

// one `git init` for the file; each repo copies it, since a git spawn costs ~85 ms on Windows and a copy costs ~20 ms
const gitTemplate = (() => { const d = mkdtempSync(join(tmpdir(), 'cto-dash-tpl-')); git(d, 'init', '-q'); return d; })();
const repo = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), 'cto-dash-'));
  cpSync(gitTemplate, root, { recursive: true });
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), body);
  }
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'init');
  return root;
};

const lineOf = (text: string, needle: string) => text.split(/\r?\n/).findIndex((l) => l.includes(needle)) + 1;

const PRODUCT = '# 產品\n\nStatus: draft\n\n## 一句話\nAssumed: 使用者是店家\n賣東西給人。\n';
const ARCHITECTURE = '# 架構\n\n沒有 Status 行。\n';
const UX = '# UX\n\nStatus: draft\n\n## 頁面地圖\n- `/orders` 訂單列表\n';
const DESIGN = '# DESIGN\n\n## 元件\n\n- `Button` `src/ui/Button.tsx` `http://localhost:6006/?path=/story/button` 按鈕\n- `Card` `src/ui/Card.tsx` 卡片\n';
const CONCEPT = '# orders\n\nStatus: draft\n\n## 目的\n下單\n\n## 頁面\n- `/orders` 訂單列表\n\nAssumed: 只有一個店\n';
const SPEC = '# orders SPEC\n\n## Interface\n\n元件: Button, Tabel\n\n## Constraints\n\n- x\n\n## Internals\n- Assumed: X\n\n## Acceptance\n- 下單\n';
const TASKS = [
  '- [x] ORD-1 建列表 (P1) (files: src/orders/)',
  '  驗收: npm test',
  '- [ ] ORD-2 父 task',
  '  - [ ] ORD-2.1 子 task (files: src/orders/)',
  '    驗收: manual: 顏色 @ http://localhost:3000/x',
  '- [ ] ORD-3 等 ORD-2.1 (after: ORD-2.1) (files: src/orders/d.ts)',
  '',
].join('\n');
const REVIEW = [
  '## 2026-12-01 首輪',
  '- Round 1: P1 0, P2 1',
  '- Left for the user:',
  '  - P3 old',
  '',
  '## 2026-12-05 收尾',
  '- Round 1: P1 0, P2 0',
  'Left for the user (prototype):',
  '- P3 a',
  '',
  '- P2 b',
  '',
].join('\n');

/** One repo with every kind of content the dashboard reads. Shots are added by withShots. Built once; each call copies it. */
let richTemplate: string | undefined;
function richRepo() {
  richTemplate ??= repo({
    'docs/cto_jev/PRODUCT.md': PRODUCT,
    'docs/cto_jev/ARCHITECTURE.md': ARCHITECTURE,
    'docs/cto_jev/UX.md': UX,
    'docs/cto_jev/INDEX.md': 'old index\n',
    'docs/cto_jev/features/orders/CONCEPT.md': CONCEPT,
    'docs/cto_jev/features/orders/SPEC.md': SPEC,
    'docs/cto_jev/features/orders/TASKS.md': TASKS,
    'docs/cto_jev/features/orders/REVIEW.md': REVIEW,
    'docs/cto_jev/features/settle/CONCEPT.md': '# settle\n\nStatus: approved\n\n## 目的\n結帳\n',
    'docs/cto_jev/features/settle/SPEC.md': '# settle SPEC\n\n## Interface\n\n元件: Button\n\n## Constraints\n\n- x\n\n## Internals\n- Assumed: Z\n',
    'docs/cto_jev/features/settle/TASKS.md': '- [x] S-1 結帳 (files: src/settle/)\n',
    'docs/cto_jev/features/settle/REVIEW.md': '# review\n',
    'docs/cto_jev/features/users/CONCEPT.md': '# users\n\nStatus: approved\n\n## 目的\n其他\n',
    'docs/cto_jev/features/users/TASKS.md': '- [x] USR-1 其他 (files: src/users/)\n',
    'DESIGN.md': DESIGN,
    'src/ui/Button.tsx': 'export const Button = 1;\n',
    'src/ui/Card.tsx': 'export const Card = 1;\n',
    'src/orders/List.tsx': "import { Button } from '../ui/Button';\nexport const List = Button;\n",
    '.cto-brain.json': JSON.stringify({ dashboard_done: [{ id: 'c1a2b3c4d', where: 'docs/cto_jev/features/orders/SPEC.md:14', at: '2026-12-09T00:00:00.000Z' }] }),
  });
  const root = mkdtempSync(join(tmpdir(), 'cto-dash-'));
  cpSync(richTemplate, root, { recursive: true });
  return root;
}

/** Shots for ORD-1 (used by Button), USR-1 (feature users neither uses nor plans Button) and ZZ-1 (no feature), under the repo's shots dir. */
function withShots(run: (root: string) => void) {
  const root = richRepo();
  const dir = join(shotsDir(root), 'ORD-1-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'urls.txt'), '1 http://localhost:3000/orders\n');
  writeFileSync(join(dir, '1-1280.png'), 'a'.repeat(10));
  writeFileSync(join(dir, '1-375.png'), 'b'.repeat(7));
  mkdirSync(join(shotsDir(root), 'USR-1-1'));
  mkdirSync(join(shotsDir(root), 'ZZ-1-1'));
  try { run(root); } finally { rmSync(shotsDir(root), { recursive: true, force: true }); }
}

const component = (d: ReturnType<typeof dashboardData>, name: string) => d.components!.find((c) => c.name === name)!;

/** Field names and value kinds, recursively; an array is compared on its first element. */
function shapeDiffs(want: unknown, got: unknown, path = '$'): string[] {
  const kind = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
  if (kind(want) !== kind(got)) return [`${path}: ${kind(want)} vs ${kind(got)}`];
  if (Array.isArray(want)) {
    const g = got as unknown[];
    if (!want.length) return [];
    return g.length ? shapeDiffs(want[0], g[0], `${path}[0]`) : [`${path}: no element to compare`];
  }
  if (want && typeof want === 'object') {
    const keys = (o: object) => Object.keys(o).sort().join(',');
    if (keys(want) !== keys(got as object)) return [`${path}: keys ${keys(want)} vs ${keys(got as object)}`];
    return Object.keys(want).flatMap((k) => shapeDiffs((want as Record<string, unknown>)[k], (got as Record<string, unknown>)[k], `${path}.${k}`));
  }
  return [];
}

test('--json: schema 1, flow true, node and entry exist, root and branch set, every full-mode field present', () => {
  const root = richRepo();
  const d = dashboardData(root);
  assert.equal(d.schema, 1);
  assert.equal(d.flow, true);
  assert.ok(existsSync(d.node));
  assert.ok(existsSync(d.entry));
  assert.equal(realpathSync.native(d.root!), realpathSync.native(root));
  assert.equal(typeof d.branch, 'string');
  assert.equal(d.stage, 'build');
  assert.equal(d.lang, 'en');
});

test('--json writes nothing: git status and INDEX.md are the same after the run', () => {
  const root = richRepo();
  const before = git(root, 'status', '--porcelain');
  dashboardData(root);
  assert.equal(git(root, 'status', '--porcelain'), before);
  assert.equal(readFileSync(join(root, 'docs/cto_jev/INDEX.md'), 'utf8'), 'old index\n');
});

test('--json without docs/cto_jev: flow false and only the base fields', () => {
  const d = dashboardData(repo({ 'README.md': 'x\n' }));
  assert.equal(d.flow, false);
  assert.deepEqual(Object.keys(d).sort(), ['branch', 'entry', 'flow', 'node', 'root', 'schema']);
});

test('--json outside a git repo: exit-0 data, flow false, root and branch null, node and entry set', () => {
  const d = dashboardData(mkdtempSync(join(tmpdir(), 'cto-nogit-')));
  assert.equal(d.flow, false);
  assert.equal(d.root, null);
  assert.equal(d.branch, null);
  assert.ok(existsSync(d.node));
  assert.ok(existsSync(d.entry));
});

test('--pending prints only schema, node, entry, flow, root, branch, stage, lang, pending, handled', () => {
  const d = dashboardData(richRepo(), { pending: true });
  assert.deepEqual(Object.keys(d).sort(), ['branch', 'entry', 'flow', 'handled', 'lang', 'node', 'pending', 'root', 'schema', 'stage']);
  assert.deepEqual(Object.keys(d.pending!).sort(), ['assumed', 'leftForUser', 'manual', 'signoff']);
});

test('pending.signoff: draft docs in order PRODUCT, CONCEPT, UX; name, hash and full text', () => {
  const root = richRepo();
  const s = dashboardData(root).pending!.signoff;
  assert.deepEqual(s.map((x) => x.path), ['docs/cto_jev/PRODUCT.md', 'docs/cto_jev/features/orders/CONCEPT.md', 'docs/cto_jev/UX.md']);
  assert.equal(s[1].name, 'orders');
  assert.equal(s[1].status, 'draft');
  assert.equal(s[1].hash, docHash(root, s[1].path));
  assert.equal(s[1].text, CONCEPT);
});

const SUM_CONCEPT = '# orders\n\nStatus: draft\n\n## 目的\n下單\n\n## 商業規則\n- 舊規則\n- Assumed: A\n\n## 不做的事\n- 不做退款\n';
const summaryOf = (root: string) => dashboardData(root).pending!.signoff.find((x) => x.path === 'docs/cto_jev/features/orders/CONCEPT.md')!.summary;

test('DASH-63: the summary of a doc never signed has no previous, every heading and its Assumed lines', () => {
  const root = richRepo();
  writeFileSync(join(root, 'docs/cto_jev/features/orders/CONCEPT.md'), SUM_CONCEPT);
  assert.deepEqual(summaryOf(root), { previous: false, changes: [], headings: ['目的', '商業規則', '不做的事'], assumed: ['- Assumed: A'] });
});

test('DASH-63: after a sign, the summary lists the sections added, changed and removed since the signed copy', () => {
  const root = richRepo();
  const path = 'docs/cto_jev/features/orders/CONCEPT.md';
  writeFileSync(join(root, path), SUM_CONCEPT);
  assert.deepEqual(signDocs(root, 'en', [path]).signed, [path]);
  writeFileSync(join(root, path), readFileSync(join(root, path), 'utf8').replace('Status: approved', 'Status: draft'));
  assert.equal(summaryOf(root).previous, true);
  assert.deepEqual(summaryOf(root).changes, [], 'only the Status line changed');
  writeFileSync(join(root, path), '# orders\n\nStatus: draft\n\n## 目的\n下單\n\n## 商業規則\n- 舊規則\n- Assumed: A\n- 新規則\n\n## 頁面\n- `/orders`\n');
  assert.deepEqual(summaryOf(root).changes, [
    { heading: '商業規則', change: 'changed', added: ['- 新規則'], removed: [] },
    { heading: '頁面', change: 'added', added: ['- `/orders`'], removed: [] },
    { heading: '不做的事', change: 'removed', added: [], removed: ['- 不做退款'] },
  ]);
});

test('DASH-63: a repeated line counts by number of times: a second copy of a line is an added line', () => {
  const root = richRepo();
  const path = 'docs/cto_jev/features/orders/CONCEPT.md';
  writeFileSync(join(root, path), SUM_CONCEPT);
  signDocs(root, 'en', [path]);
  writeFileSync(join(root, path), SUM_CONCEPT.replace('- 舊規則\n', '- 舊規則\n- 舊規則\n'));
  assert.deepEqual(summaryOf(root).changes, [{ heading: '商業規則', change: 'changed', added: ['- 舊規則'], removed: [] }]);
});

test('DASH-63: a signed copy that cannot be written does not stop the sign, and the summary has no previous', () => {
  const root = richRepo();
  const path = 'docs/cto_jev/features/orders/CONCEPT.md';
  writeFileSync(join(root, path), SUM_CONCEPT);
  writeFileSync(join(root, '.git', 'cto-signed'), 'a file where the folder would go');
  // DASH-65: two docs, so a copy error that broke the loop would leave the second one draft.
  assert.deepEqual(signDocs(root, 'en', [path, 'docs/cto_jev/PRODUCT.md']).signed, [path, 'docs/cto_jev/PRODUCT.md']);
  assert.match(readFileSync(join(root, path), 'utf8'), /^Status: approved$/m);
  assert.match(readFileSync(join(root, 'docs/cto_jev/PRODUCT.md'), 'utf8'), /^Status: approved$/m);
  writeFileSync(join(root, path), readFileSync(join(root, path), 'utf8').replace('Status: approved', 'Status: draft'));
  assert.equal(summaryOf(root).previous, false);
});

test('pending.signoff: prototype drops UX.md', () => {
  const root = richRepo();
  writeFileSync(join(root, '.cto.json'), '{"stage":"prototype"}');
  const d = dashboardData(root);
  assert.equal(d.stage, 'prototype');
  assert.ok(!d.pending!.signoff.some((x) => x.path.endsWith('UX.md')));
});

test('ARCHITECTURE.md without a Status line is not pending and is named in issues', () => {
  const d = dashboardData(richRepo());
  assert.ok(!d.pending!.signoff.some((x) => x.path.endsWith('ARCHITECTURE.md')));
  assert.ok(d.issues!.includes('docs/cto_jev/ARCHITECTURE.md: no Status line'));
});

test('fail open: UX.md that cannot be read (a folder) gives exit-0 data with docs.ux named in issues and the rest printed', () => {
  const root = richRepo();
  rmSync(join(root, 'docs/cto_jev/UX.md'));
  mkdirSync(join(root, 'docs/cto_jev/UX.md'));
  const d = dashboardData(root);
  assert.equal(d.docs!.ux, null);
  assert.ok(d.issues!.some((l) => l.startsWith('dashboard: docs.ux unreadable')));
  assert.notEqual(d.docs!.product, null);
  assert.equal(d.features!.length, 3);
});

test('docs sections keep the 1-based heading line; a section over 20,000 characters is cut and ends with …', () => {
  const root = repo({ 'docs/cto_jev/PRODUCT.md': `# 產品\n\nStatus: draft\n\n## 一句話\n${'x'.repeat(25_000)}\n` });
  const [s] = dashboardData(root).docs!.product!.sections;
  assert.equal(s.heading, '一句話');
  assert.equal(s.line, 5);
  assert.equal(s.text.length, 20_001);
  assert.ok(s.text.endsWith('…'));
});
test('a section quote is its first non-blank line as written, indent kept; text stays trimmed', () => {
  const root = repo({ 'docs/cto_jev/PRODUCT.md': '# 產品\n\nStatus: draft\n\n## 一句話\n\n  縮排的一行\n下一行\n' });
  const [s] = dashboardData(root).docs!.product!.sections;
  assert.equal(s.quote, '  縮排的一行');
  assert.equal(s.text, '縮排的一行\n下一行');
});

test('tasks: done when ticked, parent when unticked with children, blocked when (after:) is open, else ready', () => {
  const f = dashboardData(richRepo()).features!.find((x) => x.slug === 'orders')!;
  assert.deepEqual(Object.fromEntries(f.tasks.map((t) => [t.id, t.state])), { 'ORD-1': 'done', 'ORD-2': 'parent', 'ORD-2.1': 'ready', 'ORD-3': 'blocked' });
  assert.equal(f.tasks[0].priority, 'P1');
  assert.equal(f.tasks[0].accept, 'npm test');
});

test('pending.assumed: unfinished SPEC and CONCEPT lines; done features skipped; CONCEPT skipped in prototype', () => {
  const root = richRepo();
  const build = dashboardData(root).pending!.assumed;
  const spec = build.find((x) => x.file === 'docs/cto_jev/features/orders/SPEC.md');
  assert.deepEqual(spec, { file: 'docs/cto_jev/features/orders/SPEC.md', line: lineOf(SPEC, '- Assumed: X'), text: '- Assumed: X' });
  assert.equal(spec!.line, 12);
  assert.ok(build.some((x) => x.file === 'docs/cto_jev/features/orders/CONCEPT.md'));
  assert.ok(build.some((x) => x.file === 'docs/cto_jev/PRODUCT.md' && x.line === 6));
  assert.ok(!build.some((x) => x.file.includes('/settle/')));
  writeFileSync(join(root, '.cto.json'), '{"stage":"prototype"}');
  const proto = dashboardData(root).pending!.assumed;
  assert.ok(!proto.some((x) => x.file.endsWith('orders/CONCEPT.md')));
  assert.ok(proto.some((x) => x.file.endsWith('orders/SPEC.md')));
});

test('pending.leftForUser: last dated section only, P-lines, both heading forms', () => {
  const left = dashboardData(richRepo()).pending!.leftForUser;
  assert.deepEqual(left.map((x) => x.text), ['- P3 a', '- P2 b']);
  assert.deepEqual(left.map((x) => x.line), [lineOf(REVIEW, '- P3 a'), lineOf(REVIEW, '- P2 b')]);
  assert.equal(left[0].file, 'docs/cto_jev/features/orders/REVIEW.md');
  const other = repo({ 'docs/cto_jev/features/x/REVIEW.md': '## 2026-12-05\n- Round 1: P1 0\n- Left for the user:\n- P3 a\n\n- P2 b\n' });
  assert.deepEqual(dashboardData(other).pending!.leftForUser.map((x) => x.text), ['- P3 a', '- P2 b']);
});

test('DASH-56 pending.leftForUser: an item that points to a task of its feature is not listed; an unknown id still is', () => {
  const root = repo({
    'docs/cto_jev/features/x/TASKS.md': '- [ ] X-7 fix a (files: src/a/)\n',
    'docs/cto_jev/features/x/REVIEW.md': '## 2026-12-05\n- Round 1: P1 0\n- Left for the user:\n  - P3 a → X-7 (user: fix).\n  - P3 b → X-99 (typo).\n  - P3 c\n',
  });
  assert.deepEqual(dashboardData(root).pending!.leftForUser.map((x) => x.text.trim()), ['- P3 b → X-99 (typo).', '- P3 c']);
});

test('DASH-57 pending.leftForUser: an item that points to another feature task is still listed', () => {
  const root = repo({
    'docs/cto_jev/features/x/TASKS.md': '- [ ] X-7 fix a (files: src/a/)\n',
    'docs/cto_jev/features/x/REVIEW.md': '## 2026-12-05\n- Round 1: P1 0\n- Left for the user:\n  - P3 d → Y-3 (other feature).\n',
    'docs/cto_jev/features/y/TASKS.md': '- [ ] Y-3 fix d (files: src/d/)\n',
  });
  assert.deepEqual(dashboardData(root).pending!.leftForUser.map((x) => x.text.trim()), ['- P3 d → Y-3 (other feature).']);
});

test('pending.manual: text split at the last " @ "; bare manual has where null; checked tasks not listed', () => {
  const d = dashboardData(richRepo());
  assert.deepEqual(d.pending!.manual, [{ id: 'ORD-2.1', feature: 'orders', file: 'docs/cto_jev/features/orders/TASKS.md', line: 4, what: '顏色', where: 'http://localhost:3000/x', task: '  - [ ] ORD-2.1 子 task (files: src/orders/)' }]);
  const root = repo({
    'docs/cto_jev/features/x/TASKS.md': [
      '- [ ] MAN-1 看 (files: src/a/)',
      '  驗收: manual: 看 a @ b @ http://x',
      '- [ ] MAN-2 檢查畫面 (files: src/b/)',
      '  驗收: manual',
      '- [x] MAN-3 已做 (files: src/c/)',
      '  驗收: manual: 顏色 @ http://x',
      '',
    ].join('\n'),
  });
  const m = dashboardData(root).pending!.manual;
  assert.deepEqual(m.map((x) => [x.id, x.what, x.where]), [['MAN-1', '看 a @ b', 'http://x'], ['MAN-2', '檢查畫面', null]]);
});

test('pages: each UX page with its line and the features whose CONCEPT 頁面 lists it', () => {
  const d = dashboardData(richRepo());
  assert.deepEqual(d.pages!.map((p) => ({ id: p.id, line: p.line, features: p.features })), [{ id: '/orders', line: lineOf(UX, '`/orders`'), features: ['orders'] }]);
  assert.deepEqual(d.features!.find((f) => f.slug === 'orders')!.pages, ['/orders']);
});

test('components: story from DESIGN.md, plannedBy from SPEC 元件:, shots from the features that use or plan it', () => {
  withShots((root) => {
    const d = dashboardData(root);
    const button = component(d, 'Button');
    assert.deepEqual(button.usedBy, ['orders']);
    assert.deepEqual(button.plannedBy, ['orders', 'settle']);
    assert.equal(button.story, 'http://localhost:6006/?path=/story/button');
    assert.equal(button.quote, DESIGN.split(/\r?\n/)[button.line - 1], 'the raw DESIGN.md entry line, found again by the worker');
    assert.ok(button.quote !== null && button.quote.startsWith('- `Button`'));
    assert.deepEqual(button.shots, ['ORD-1-1']);
    assert.ok(!button.shots.includes('USR-1-1'), 'a shot from a feature that neither uses nor plans Button is excluded');
    assert.equal(component(d, 'Card').story, null);
  });
});

test('issues: a SPEC 元件: name missing from DESIGN.md, and a done feature that does not import its planned component', () => {
  const issues = dashboardData(richRepo()).issues!;
  assert.ok(issues.includes('features/orders/SPEC.md: component Tabel is not in DESIGN.md ## 元件'));
  assert.ok(issues.includes('features/settle: component Button is in SPEC 元件: but not imported'));
});

test('screenshots: <task>-<round> folder with its urls and png files (relative path, width, bytes)', () => {
  withShots((root) => {
    const d = dashboardData(root);
    assert.equal(d.shotsDir, shotsDir(root));
    assert.deepEqual(d.screenshots!.find((s) => s.name === 'ORD-1-1'), {
      name: 'ORD-1-1',
      task: 'ORD-1',
      round: 1,
      urls: [{ n: 1, url: 'http://localhost:3000/orders', files: [{ path: 'ORD-1-1/1-1280.png', width: 1280, bytes: 10 }, { path: 'ORD-1-1/1-375.png', width: 375, bytes: 7 }] }],
    });
  });
});

test('screenshots: no shots folder gives an empty list, and that is not an issue', () => {
  const d = dashboardData(richRepo());
  assert.deepEqual(d.screenshots, []);
  assert.ok(!d.issues!.some((i) => i.startsWith('dashboard: screenshots unreadable')), d.issues!.join('; '));
});

test('shotsDir: <tmp>/cto-shots/<12 hex>, outside .git; a linked worktree gets its own folder', () => {
  const root = richRepo();
  assert.equal(dirname(shotsDir(root)), join(tmpdir(), 'cto-shots'));
  assert.match(shotsDir(root), /[0-9a-f]{12}$/);
  assert.ok(!shotsDir(root).includes('.git'));
  const wt = join(mkdtempSync(join(tmpdir(), 'cto-wt-')), 'wt');
  git(root, 'worktree', 'add', '-q', '--detach', wt);
  assert.equal(dashboardData(wt).shotsDir, shotsDir(wt));
  assert.notEqual(shotsDir(wt), shotsDir(root));
});

test('handled: the brain dashboard_done list, or [] when there is none', () => {
  assert.deepEqual(dashboardData(richRepo()).handled, [{ id: 'c1a2b3c4d', where: 'docs/cto_jev/features/orders/SPEC.md:14', at: '2026-12-09T00:00:00.000Z' }]);
  assert.deepEqual(dashboardData(repo({ 'docs/cto_jev/INDEX.md': 'x\n' })).handled, []);
  const junk = { id: 'c1a2b3c4d', where: 'docs/cto_jev/PRODUCT.md:1', at: 't' };
  const brain = { dashboard_done: [null, 7, { id: 'c1a2b3c4d' }, { ...junk, at: 1 }, junk] };
  assert.deepEqual(dashboardData(repo({ 'docs/cto_jev/INDEX.md': 'x\n', '.cto-brain.json': JSON.stringify(brain) })).handled, [junk], 'only {id, where, at} strings');
});

test('the full --json output has the field names and value kinds of src/dashboard.fixture.json', () => {
  withShots((root) => {
    // DASH-68: PRODUCT.md signed, then edited back to draft, so summary.changes has an element whose shape is compared.
    const product = join(root, 'docs/cto_jev/PRODUCT.md');
    signDocs(root, 'en', ['docs/cto_jev/PRODUCT.md']);
    writeFileSync(product, readFileSync(product, 'utf8').replace('Status: approved', 'Status: draft').replace('賣東西給人。', '賣東西給人。\n也收訂金。'));
    const actual = JSON.parse(JSON.stringify(dashboardData(root)));
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'src', 'dashboard.fixture.json'), 'utf8'));
    assert.deepEqual(shapeDiffs(fixture, actual), []);
  });
});

// ---------- cto dashboard sign / done ----------

const CONCEPT_PATH = 'docs/cto_jev/features/orders/CONCEPT.md';
const PRODUCT_PATH = 'docs/cto_jev/PRODUCT.md';
const NO_AGENT: NodeJS.ProcessEnv = {}; // passed explicitly: the test runner may itself sit in an agent's shell
const status = (root: string, p: string) => readFileSync(join(root, p), 'utf8').match(/^Status: (\w+)/m)![1];
const brainOf = (root: string) => JSON.parse(readFileSync(join(root, '.cto-brain.json'), 'utf8'));

/** richRepo with a brain whose sessions hold the given baselines (a legacy array entry is allowed). */
function signRepo(sessions: Record<string, unknown> = { s1: {}, s2: {} }) {
  const root = richRepo();
  writeFileSync(join(root, '.cto-brain.json'), JSON.stringify({ signoff_baseline: sessions }));
  return root;
}

test('sign: a draft CONCEPT with its current hash is approved, and every session baseline holds the hash (a legacy array entry is converted)', () => {
  const root = signRepo({ s1: {}, old: [PRODUCT_PATH] });
  const hash = docHash(root, CONCEPT_PATH);
  assert.deepEqual(dashboardSign(root, CONCEPT_PATH, hash, NO_AGENT), { code: 0, message: `signed ${CONCEPT_PATH}` });
  assert.equal(status(root, CONCEPT_PATH), 'approved');
  assert.deepEqual(brainOf(root).signoff_baseline, { s1: { [CONCEPT_PATH]: hash }, old: { [PRODUCT_PATH]: '', [CONCEPT_PATH]: hash } });
});

test('sign: a path in another case signs the doc under its real spelling, so the stop check finds it', () => {
  const root = signRepo();
  const hash = docHash(root, CONCEPT_PATH);
  assert.equal(dashboardSign(root, CONCEPT_PATH.toLowerCase(), hash, NO_AGENT).code, 0);
  assert.equal(status(root, CONCEPT_PATH), 'approved');
  assert.deepEqual(brainOf(root).signoff_baseline, { s1: { [CONCEPT_PATH]: hash }, s2: { [CONCEPT_PATH]: hash } });
});

test('sign: a hash that is not the doc\'s current docHash → exit 2, doc still draft, baseline untouched', () => {
  const root = signRepo();
  assert.equal(dashboardSign(root, CONCEPT_PATH, 'a'.repeat(64), NO_AGENT).code, 2);
  assert.equal(status(root, CONCEPT_PATH), 'draft');
  assert.deepEqual(brainOf(root).signoff_baseline, { s1: {}, s2: {} });
});

test('sign: a malformed hash (short, uppercase) → exit 3 and nothing changes', () => {
  const root = signRepo();
  const hash = docHash(root, CONCEPT_PATH);
  for (const bad of ['x', hash.slice(0, 63), hash.toUpperCase()]) {
    assert.equal(dashboardSign(root, CONCEPT_PATH, bad, NO_AGENT).code, 3, bad);
  }
  assert.equal(status(root, CONCEPT_PATH), 'draft');
  assert.deepEqual(brainOf(root).signoff_baseline, { s1: {}, s2: {} });
});

test('sign: approved doc, SPEC.md, a missing path → exit 3, nothing changes', () => {
  const root = signRepo();
  writeFileSync(join(root, PRODUCT_PATH), 'Status: approved\n');
  const hash = docHash(root, 'docs/cto_jev/features/orders/SPEC.md');
  assert.equal(dashboardSign(root, PRODUCT_PATH, docHash(root, PRODUCT_PATH), NO_AGENT).code, 3, 'already approved');
  assert.equal(dashboardSign(root, 'docs/cto_jev/features/orders/SPEC.md', hash, NO_AGENT).code, 3, 'SPEC.md is not a sign-off doc');
  assert.equal(dashboardSign(root, 'docs/cto_jev/features/nope/CONCEPT.md', 'a'.repeat(64), NO_AGENT).code, 3, 'missing');
  assert.equal(status(root, PRODUCT_PATH), 'approved');
  assert.deepEqual(brainOf(root).signoff_baseline, { s1: {}, s2: {} });
});

test('sign: prototype refuses UX.md with exit 3; build signs it', () => {
  const root = signRepo();
  const hash = docHash(root, 'docs/cto_jev/UX.md');
  writeFileSync(join(root, '.cto.json'), '{"stage":"prototype"}');
  assert.equal(dashboardSign(root, 'docs/cto_jev/UX.md', hash, NO_AGENT).code, 3);
  assert.equal(status(root, 'docs/cto_jev/UX.md'), 'draft');
  writeFileSync(join(root, '.cto.json'), '{"stage":"build"}');
  assert.equal(dashboardSign(root, 'docs/cto_jev/UX.md', hash, NO_AGENT).code, 0);
  assert.equal(status(root, 'docs/cto_jev/UX.md'), 'approved');
});

test('sign: in an agent shell (any marker in the env) → exit 4, doc still draft, baseline untouched', () => {
  const root = signRepo();
  const hash = docHash(root, CONCEPT_PATH);
  for (const k of AGENT_MARKERS) {
    assert.equal(dashboardSign(root, CONCEPT_PATH, hash, { [k]: '1' }).code, 4, k);
  }
  assert.equal(status(root, CONCEPT_PATH), 'draft');
  assert.deepEqual(brainOf(root).signoff_baseline, { s1: {}, s2: {} });
});

test('sign: a marker key set to an empty value (`CLAUDECODE= cto …`) still refuses → exit 4, doc still draft', () => {
  const root = signRepo();
  const hash = docHash(root, CONCEPT_PATH);
  for (const k of AGENT_MARKERS) {
    assert.equal(dashboardSign(root, CONCEPT_PATH, hash, { [k]: '' }).code, 4, `${k}=`);
  }
  assert.equal(status(root, CONCEPT_PATH), 'draft');
});

test('sign: a failed signDocs (it writes nothing) → exit 1, doc unchanged, every baseline back as it was', () => {
  const root = signRepo({ s1: {}, old: [PRODUCT_PATH] });
  const hash = docHash(root, CONCEPT_PATH);
  // Injected instead of a read-only file: root ignores chmod, so a chmod-based failure would not fail under root.
  let calls = 0;
  const failing = () => { calls++; return { signed: [] }; };
  assert.equal(dashboardSign(root, CONCEPT_PATH, hash, NO_AGENT, failing).code, 1);
  assert.ok(calls > 0, 'the injected signDocs ran');
  assert.equal(status(root, CONCEPT_PATH), 'draft');
  assert.deepEqual(brainOf(root).signoff_baseline, { s1: {}, old: [PRODUCT_PATH] });
});

test('sign and done from a subfolder act on the git toplevel: the doc is approved and a repo-root file:line is accepted', () => {
  const root = signRepo({ s1: {} });
  const sub = join(root, 'src', 'orders');
  const hash = docHash(root, CONCEPT_PATH);
  assert.equal(dashboardSign(sub, CONCEPT_PATH, hash, NO_AGENT).code, 0);
  assert.equal(status(root, CONCEPT_PATH), 'approved');
  assert.deepEqual(dashboardDone(sub, 'c9z8y7x6w', 'docs/cto_jev/features/orders/SPEC.md:20'), { code: 0, message: 'ok' });
  assert.equal(dashboardData(root).handled!.at(-1)!.id, 'c9z8y7x6w');
});

test('done: a failed brain save → exit 1 and the entry is not listed', () => {
  const root = richRepo();
  // saveBrain writes its temp file at a pid-named path; a folder there makes the write fail for root too.
  const tmp = join(root, `.cto-brain.json.${process.pid}.tmp`);
  mkdirSync(tmp);
  try {
    assert.equal(dashboardDone(root, 'c9z8y7x6w', 'docs/cto_jev/features/orders/SPEC.md:20').code, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  assert.deepEqual(dashboardData(root).handled!.map((h) => h.id), ['c1a2b3c4d']);
});

test('done: a valid id and file:line are recorded, and handled shows them', () => {
  const root = richRepo();
  assert.deepEqual(dashboardDone(root, 'c9z8y7x6w', 'docs/cto_jev/features/orders/SPEC.md:20'), { code: 0, message: 'ok' });
  const last = dashboardData(root).handled!.at(-1)!;
  assert.equal(last.id, 'c9z8y7x6w');
  assert.equal(last.where, 'docs/cto_jev/features/orders/SPEC.md:20');
});

test('done: a bad id, or a where that is not a repo .md file:line, → exit 1 and nothing recorded', () => {
  const root = richRepo();
  const before = brainOf(root).dashboard_done.length;
  for (const id of ['x;rm', 'c1a2b3c4', 'C1A2B3C4D']) {
    assert.equal(dashboardDone(root, id, 'docs/cto_jev/features/orders/SPEC.md:14').code, 1, id);
  }
  for (const where of ['../../etc/passwd:1', 'a.ts:3', 'docs/cto_jev/features/orders/NOPE.md:1', '../outside.md:1', 'docs/cto_jev/features/orders/SPEC.md']) {
    assert.equal(dashboardDone(root, 'c1a2b3c4d', where).code, 1, where);
  }
  assert.equal(brainOf(root).dashboard_done.length, before);
});

test('done: the 201st entry drops the oldest; 200 are kept', () => {
  const root = richRepo();
  const full = Array.from({ length: 200 }, (_, i) => ({ id: `c${String(i).padStart(8, '0')}`, where: 'docs/cto_jev/features/orders/SPEC.md:14', at: '2026-12-09T00:00:00.000Z' }));
  writeFileSync(join(root, '.cto-brain.json'), JSON.stringify({ dashboard_done: full }));
  assert.equal(dashboardDone(root, 'c12345678', 'docs/cto_jev/features/orders/SPEC.md:14').code, 0);
  const list = brainOf(root).dashboard_done;
  assert.equal(list.length, 200);
  assert.equal(list[0].id, 'c00000001');
  assert.equal(list.at(-1).id, 'c12345678');
});

test('saveKeeping from a stale copy keeps the disk dashboard_done that was recorded after the copy was read', () => {
  const root = richRepo();
  const stale = loadBrain(root);
  assert.equal(dashboardDone(root, 'c9z8y7x6w', 'docs/cto_jev/features/orders/SPEC.md:20').code, 0);
  saveKeeping(root, stale);
  assert.deepEqual(brainOf(root).dashboard_done.map((d: { id: string }) => d.id), ['c1a2b3c4d', 'c9z8y7x6w']);
});

test('the Orca plugin ships with cto and carries the same version', () => {
  const root = join(import.meta.dirname, '..');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string; files: string[] };
  const plugin = JSON.parse(readFileSync(join(root, 'orca-plugin', 'orca-plugin.json'), 'utf8')) as { version: string };
  assert.equal(plugin.version, pkg.version);
  // What npm would actually ship, not the `files` strings: a broad pattern or a .spec file must show up here.
  const shipped: string[] = (JSON.parse(execSync('npm pack --dry-run --json', { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))[0].files as { path: string }[]).map((f) => f.path);
  assert.ok(shipped.includes('orca-plugin/orca-plugin.json'));
  assert.ok(shipped.some((p) => p.startsWith('orca-plugin/src/')), 'the plugin source ships');
  assert.deepEqual(shipped.filter((p) => p.startsWith('orca-plugin/') && p !== 'orca-plugin/orca-plugin.json' && !p.startsWith('orca-plugin/src/')), [], 'no other plugin file (.orca/, node_modules)');
  assert.deepEqual(shipped.filter((p) => p.startsWith('orca-plugin/src/') && /\.(test|spec)\./.test(p)), [], 'no plugin test file');
});

test('DASH-60: the plugin manifest lists every Orca event the sidebar, the full view and the worker subscribe to', () => {
  // Orca filters view events by contributes.events too (DASH-59), so a listener without a manifest entry never fires.
  const dir = join(import.meta.dirname, '..', 'orca-plugin');
  const manifest = JSON.parse(readFileSync(join(dir, 'orca-plugin.json'), 'utf8')) as { contributes: { events: { on: string }[] } };
  const listed = new Set(manifest.contributes.events.map((e) => e.on));
  const used = new Set(['panel.tsx', 'editor.tsx', 'worker.ts'].flatMap((f) =>
    [...readFileSync(join(dir, 'src', f), 'utf8').matchAll(/\bon\(\s*['"]([a-z]+\.[a-z.]+)['"]/g)].map((m) => m[1])));
  assert.ok(used.has('workspace.created'), 'the scan finds the listeners');
  assert.deepEqual([...used].filter((e) => !listed.has(e)), []);
});

test('INDEX.md opens in the cto view by default', () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'orca-plugin', 'orca-plugin.json'), 'utf8')) as
    { contributes: { customEditors: { filenames: string[]; priority?: string }[] } };
  const editor = manifest.contributes.customEditors.find((e) => e.filenames.includes('INDEX.md'));
  assert.equal(editor?.priority, 'default');
});
