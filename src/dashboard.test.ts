import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { dashboardData, shotsDir } from './dashboard.js';
import { docHash } from './signoff.js';

process.env.APPDATA = mkdtempSync(join(tmpdir(), 'cto-home-')); // never read the user's real keys and prefs
// never read the developer's git config (a global core.hooksPath or commit.gpgsign breaks the temp repos)
process.env.GIT_CONFIG_GLOBAL = join(mkdtempSync(join(tmpdir(), 'cto-gitconfig-')), 'gitconfig');
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.CTO_LANG = 'en';

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' });

const repo = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), 'cto-dash-'));
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), body);
  }
  git(root, 'init', '-q');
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

/** One repo with every kind of content the dashboard reads. Shots are added by withShots. */
function richRepo() {
  return repo({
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
  for (const k of ['pending', 'handled', 'docs', 'pages', 'components', 'features', 'shotsDir', 'screenshots', 'issues']) assert.ok(k in d, k);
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

test('pending.manual: text split at the last " @ "; bare manual has where null; checked tasks not listed', () => {
  const d = dashboardData(richRepo());
  assert.deepEqual(d.pending!.manual, [{ id: 'ORD-2.1', feature: 'orders', file: 'docs/cto_jev/features/orders/TASKS.md', line: 4, what: '顏色', where: 'http://localhost:3000/x' }]);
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
    assert.deepEqual(button.shots, ['ORD-1-1']);
    assert.ok(!button.shots.includes('USR-1-1'), 'a shot from a feature that neither uses nor plans Button is excluded');
    assert.equal(component(d, 'Card').story, null);
  });
});

test('components: each accepted import form counts as use; a look-alike path does not', () => {
  for (const line of ["import { Button } from '../ui/Button';", "import { Button } from '@/ui/Button';", "export { Button } from '../ui/Button';", "import '../ui/Button';"]) {
    const root = richRepo();
    writeFileSync(join(root, 'src/orders/List.tsx'), `${line}\n`);
    assert.deepEqual(component(dashboardData(root), 'Button').usedBy, ['orders'], line);
  }
  const root = richRepo();
  writeFileSync(join(root, 'src/orders/List.tsx'), "import { Button } from '../ui/ButtonGroup';\n");
  assert.deepEqual(component(dashboardData(root), 'Button').usedBy, []);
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

test('screenshots: no shots folder gives an empty list', () => {
  assert.deepEqual(dashboardData(richRepo()).screenshots, []);
});

test('shotsDir: <tmp>/cto-shots/<12 hex>, outside .git; a linked worktree gets its own folder', () => {
  const root = richRepo();
  assert.match(shotsDir(root), /[\\/]cto-shots[\\/][0-9a-f]{12}$/);
  assert.ok(!shotsDir(root).includes('.git'));
  const wt = join(mkdtempSync(join(tmpdir(), 'cto-wt-')), 'wt');
  git(root, 'worktree', 'add', '-q', '--detach', wt);
  assert.equal(dashboardData(wt).shotsDir, shotsDir(wt));
  assert.notEqual(shotsDir(wt), shotsDir(root));
});

test('handled: the brain dashboard_done list, or [] when there is none', () => {
  assert.deepEqual(dashboardData(richRepo()).handled, [{ id: 'c1a2b3c4d', where: 'docs/cto_jev/features/orders/SPEC.md:14', at: '2026-12-09T00:00:00.000Z' }]);
  assert.deepEqual(dashboardData(repo({ 'docs/cto_jev/INDEX.md': 'x\n' })).handled, []);
});

test('the full --json output has the field names and value kinds of src/dashboard.fixture.json', () => {
  withShots((root) => {
    const actual = JSON.parse(JSON.stringify(dashboardData(root)));
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'src', 'dashboard.fixture.json'), 'utf8'));
    assert.deepEqual(shapeDiffs(fixture, actual), []);
  });
});
