import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { gitPath, loadConfig } from './brain.js';
import { brief, displayWidth, flowIssues, lineCount } from './brief.js';

process.env.APPDATA = mkdtempSync(join(tmpdir(), 'cto-home-')); // never read the user's real keys and prefs
// never read the developer's git config (a global core.hooksPath or commit.gpgsign breaks the temp repos)
process.env.GIT_CONFIG_GLOBAL = join(mkdtempSync(join(tmpdir(), 'cto-gitconfig-')), 'gitconfig');
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
process.env.GIT_CONFIG_NOSYSTEM = '1';

// one `git init` for the file; each repo copies it, since a git spawn costs ~85 ms on Windows and a copy costs ~20 ms
const gitTemplate = (() => {
  const d = mkdtempSync(join(tmpdir(), 'cto-brief-tpl-'));
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'init', '-q'], { cwd: d });
  return d;
})();
const repo = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), 'cto-brief-'));
  cpSync(gitTemplate, root, { recursive: true });
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), body);
  }
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: root });
  git('add', '.');
  git('commit', '-qm', 'init');
  return root;
};

test('gitPath is an absolute git, and a git planted in the folder the lookup runs in is never the one used', () => {
  const root = mkdtempSync(join(tmpdir(), 'cto-gitpath-'));
  const marker = join(root, 'planted-ran'); // a planted git that runs leaves this behind
  writeFileSync(join(root, 'git.exe'), 'planted: not a program');
  writeFileSync(join(root, 'git'), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
  // The lookup runs in root, so a search of that folder would find both planted files and fail the test.
  const resolved = gitPath(root);
  assert.equal(isAbsolute(resolved), true, resolved);
  assert.equal(resolved.toLowerCase().startsWith(root.toLowerCase()), false, resolved);
  assert.notEqual(resolved, join(root, 'git.exe'));
  assert.notEqual(resolved, join(root, 'git'));
  assert.equal(gitPath(root), resolved); // resolved once per process and folder
  execFileSync(resolved, ['--version'], { cwd: root, stdio: 'ignore' });
  assert.equal(existsSync(marker), false);
});

test('gitPath drops a relative PATH entry, so a git planted in it (relative to the lookup folder) is not used', () => {
  const root = mkdtempSync(join(tmpdir(), 'cto-relpath-'));
  const bin = join(root, 'relbin');
  mkdirSync(bin);
  writeFileSync(join(bin, process.platform === 'win32' ? 'git.exe' : 'git'), process.platform === 'win32' ? 'planted: not a program' : '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = ['relbin', saved ?? ''].join(delimiter);
  try {
    const resolved = gitPath(root);
    assert.equal(isAbsolute(resolved), true, resolved);
    assert.equal(resolved.toLowerCase().startsWith(bin.toLowerCase()), false, resolved);
  } finally {
    process.env.PATH = saved;
  }
});

test('gitPath reads a PATH entry written in double quotes, which Windows accepts', { skip: process.platform !== 'win32' }, () => {
  const real = gitPath();
  assert.match(real, /git\.exe$/i);
  const saved = process.env.PATH;
  process.env.PATH = `"${dirname(real)}"`;
  try {
    assert.equal(gitPath().toLowerCase(), real.toLowerCase());
  } finally {
    process.env.PATH = saved;
  }
});

test('gitPath with no git on PATH (Windows): not a bare git, which Windows would look up in the repo folder first', { skip: process.platform !== 'win32' }, () => {
  const saved = process.env.PATH;
  process.env.PATH = mkdtempSync(join(tmpdir(), 'cto-nogit-'));
  try {
    const bin = gitPath();
    assert.notEqual(bin, 'git');
    assert.equal(isAbsolute(bin), true, bin);
    assert.equal(existsSync(bin), false, 'it names no file, so git calls fail as with no git installed');
  } finally {
    process.env.PATH = saved;
  }
  assert.match(gitPath(), /git\.exe$/i, 'the real PATH resolves again');
});

test('brief shows the flow: ready in order, run-together set, overlap note, blocked with missing ids, sign-offs, unknown fields', () => {
  const F = 'docs/cto_jev/features';
  const root = repo({
    'PLAN.md': '- [ ] other checklist item\n',
    'docs/cto_jev/PRODUCT.md': '- Who pays: (unknown)\n- Pricing: unknown\n- [ ] not a plan item\n',
    'docs/cto_jev/ARCHITECTURE.md': '- Database: unknown\n- Host: fly\n',
    [`${F}/billing/CONCEPT.md`]: 'Status: approved\n## 目的\nBill them\n',
    [`${F}/billing/SPEC.md`]: 'Status: approved\n',
    [`${F}/customers/CONCEPT.md`]: 'Status: draft\n## 目的\nCustomers\n',
    [`${F}/customers/SPEC.md`]: '## Interface\n',
    [`${F}/permissions/SPEC.md`]: 'Status: draft\n', // a pre-0.12 SPEC: its Status line is not a pending sign-off
    [`${F}/customers/TASKS.md`]: [
      '- [ ] CUST-1 Customer list',
      '  - [x] CUST-1.1 Schema (files: src/customers/db/)',
      '  - [ ] CUST-1.2 List UI (files: src/customers/ui/)',
      '        accept: npm test -- ui',
      '  - [ ] CUST-1.3 Shared types (after: PERM-9, CUST-1.2) (files: src/types/)',
      '- [ ] CUST-2 Export (files: src/customers/)',
      '      accept: manual',
      '',
    ].join('\n'),
    [`${F}/permissions/CONCEPT.md`]: 'Status: approved\n',
    [`${F}/permissions/TASKS.md`]: '- [ ] PERM-3 Role cache (files: src/auth/cache/)\n      accept: npm test -- auth\n',
  });
  const lines = brief(root);
  const b = lines.join('\n');
  assert.ok(existsSync(join(root, 'docs/cto_jev/INDEX.md')), 'brief regenerates INDEX.md');
  assert.match(b, /^Features · 3 · 2 active · 1 planned · sign-off pending: customers \(concept draft\)$/m);
  assert.match(b, /^Ready · 3 \(run together: CUST-1\.2, PERM-3\)$/m);
  const ready = lines.filter((l) => /^  (CUST|PERM)-\S+ .*(accept:)/.test(l));
  assert.deepEqual(ready.map((l) => l.trim().split(/\s+/)[0]), ['CUST-1.2', 'CUST-2', 'PERM-3'], 'ready tasks in file order');
  assert.match(ready[0], /^  CUST-1\.2  List UI\s+files src\/customers\/ui\/\s+accept: npm test -- ui$/);
  assert.match(ready[1], /^  CUST-2\s+Export\s+files src\/customers\/\s+accept: manual\s+\(overlaps CUST-1\.2: run after\)$/);
  assert.match(b, /^Blocked · 1$/m);
  assert.match(b, /^  CUST-1\.3  Shared types\s+waiting on PERM-9 \(missing\), CUST-1\.2$/m);
  assert.match(b, /^Unknown fields · PRODUCT\.md 2 · ARCHITECTURE\.md 1$/m);
  assert.ok(lines.every((l) => l.length <= 120), `lines fit on one screen:\n${lines.filter((l) => l.length > 120).join('\n')}`);
  // other checklists still show; the flow's own docs are not listed twice
  assert.match(b, /^Open plan items · PLAN\.md 1 · 1 unchecked$/m);
  assert.match(b, /- \[ \] other checklist item/);
  assert.ok(!b.includes('not a plan item'), 'checklists under docs/cto_jev/ are not plan items');
  assert.ok(b.indexOf('Features ·') < b.indexOf('Open plan items'), 'flow section comes first');
});

test('brief Ready: P1 first, untagged as P2, P3 last, file order within a rank; (seq) never in the run-together set', () => {
  const lines = brief(repo({
    'docs/cto_jev/features/a/TASKS.md': [
      '- [ ] A-1 polish (P3) (files: src/a1/)',
      '- [ ] A-2 normal (files: src/a2/)',
      '- [ ] A-3 urgent (P1) (files: src/a3/)',
      '- [ ] A-4 migrate (seq) (P1) (files: db/)',
      '- [ ] A-5 also normal (P2) (files: src/a5/)',
      '- [ ] A-6 untagged (P3)',
      '',
    ].join('\n'),
  }));
  const ids = lines.filter((l) => /^  A-\d /.test(l)).map((l) => l.trim().split(/\s+/)[0]);
  assert.deepEqual(ids, ['A-3', 'A-4', 'A-2', 'A-5', 'A-1', 'A-6']);
  assert.match(lines.join('\n'), /^Ready · 6 \(run together: A-3, A-2, A-5, A-1\)$/m);
  assert.match(lines.join('\n'), /^  A-4\s+P1 migrate .*\(seq: runs alone\)$/m);
  assert.match(lines.join('\n'), /^  A-6\s+P3 untagged .*\(no files: runs alone; add \(files:\)\)$/m, 'a task with no (files:) never joins a wave');
});

test('brief holds a finding task while its feature has another Ready task: Waiting · findings, not Ready or run together', () => {
  const tasks = '- [ ] A-1 List UI (files: src/a1/)\n- [ ] A-2 (P2) Review finding (wave UI-1): tidy the list (files: src/a2/)\n';
  const lines = brief(repo({ 'docs/cto_jev/features/a/TASKS.md': tasks }));
  const b = lines.join('\n');
  const at = (h: string) => lines.findIndex((l) => l.startsWith(h));
  assert.match(b, /^Ready · 1$/m, 'the finding is not counted as Ready');
  const ready = lines.slice(at('Ready ·') + 1, at('Waiting ·')).filter((l) => /^  A-\d/.test(l)).map((l) => l.trim().split(/\s+/)[0]);
  assert.deepEqual(ready, ['A-1']);
  assert.match(b, /^Waiting · findings · 1$/m);
  assert.match(b, /^  A-2\s+P2 Review finding \(wave UI-1\): tidy the list\s+runs as one cleanup wave after the feature's other tasks$/m);
  assert.ok(!b.includes('run together: A-1, A-2') && !/run together: .*A-2/.test(b), 'not run together');
});

test('brief Cleanup wave: a feature with only finding tasks gets one Cleanup wave line counted as Ready; no Waiting line', () => {
  const lines = brief(repo({
    'docs/cto_jev/features/a/TASKS.md': '- [ ] A-1 (P2) Review finding (wave X): one (files: src/a1/)\n- [ ] A-2 (P2) Review finding (wave X): two (files: src/a2/)\n',
  }));
  const b = lines.join('\n');
  assert.match(b, /^Ready · 2$/m, 'the cleanup wave counts as Ready');
  assert.match(b, /^Cleanup wave · a · A-1, A-2$/m);
  assert.ok(!b.includes('run together'), 'a cleanup wave is not run together');
  assert.ok(!b.includes('Waiting ·'));
});

test('brief Waiting: only the feature with another Ready task holds its findings; a finding-only feature runs', () => {
  const lines = brief(repo({
    'docs/cto_jev/features/a/TASKS.md': '- [ ] A-1 List UI (files: src/a1/)\n- [ ] A-2 (P2) Review finding (wave A-0): tidy (files: src/a2/)\n',
    'docs/cto_jev/features/b/TASKS.md': '- [ ] B-1 (P2) Review finding (wave B-0): tidy (files: src/b1/)\n',
  }));
  const b = lines.join('\n');
  assert.match(b, /^Ready · 2$/m);
  assert.match(b, /^Cleanup wave · b · B-1$/m, 'the finding-only feature runs as its own cleanup wave');
  assert.ok(!/run together: .*B-1/.test(b), 'B-1 is not run together with A-1');
  assert.match(b, /^Waiting · findings · 1$/m);
  assert.match(b, /^  A-2 .*runs as one cleanup wave/m);
  assert.ok(!/^  B-1 .*runs as one cleanup wave/m.test(b), 'the finding-only feature is not held');
});

test('brief Ready: a (P1) finding is never held; it runs like a normal task', () => {
  const b = brief(repo({
    'docs/cto_jev/features/a/TASKS.md': '- [ ] A-1 List UI (files: src/a1/)\n- [ ] A-2 (P1) Review finding (wave UI-1): crash on empty list (files: src/a2/)\n',
  })).join('\n');
  assert.match(b, /^Ready · 2 \(run together: A-2, A-1\)$/m, 'P1 sorts first, like any P1 task');
  assert.ok(!b.includes('Waiting ·'), 'the P1 finding is not waiting');
  assert.ok(!b.includes('Cleanup wave'), 'a P1 finding is not a cleanup wave');
});

test('brief Cleanup wave: a finding-only feature beside another feature normal tasks gets its own line, not run together', () => {
  const b = brief(repo({
    'docs/cto_jev/features/a/TASKS.md': '- [ ] A-1 List UI (files: src/a1/)\n- [ ] A-2 Cart UI (files: src/a2/)\n',
    'docs/cto_jev/features/b/TASKS.md': '- [ ] B-1 (P2) Review finding (wave B-0): tidy (files: src/b1/)\n',
  })).join('\n');
  assert.match(b, /^Ready · 3 \(run together: A-1, A-2\)$/m);
  assert.match(b, /^Cleanup wave · b · B-1$/m);
  assert.ok(!/run together: .*B-1/.test(b), 'B-1 is not run together with A-1 and A-2');
});

test('brief Cleanup wave: two finding-only features get two cleanup lines', () => {
  const b = brief(repo({
    'docs/cto_jev/features/a/TASKS.md': '- [ ] A-1 (P2) Review finding (wave A-0): one (files: src/a1/)\n',
    'docs/cto_jev/features/b/TASKS.md': '- [ ] B-1 (P2) Review finding (wave B-0): two (files: src/b1/)\n',
  })).join('\n');
  assert.match(b, /^Ready · 2$/m);
  assert.match(b, /^Cleanup wave · a · A-1$/m);
  assert.match(b, /^Cleanup wave · b · B-1$/m);
  assert.ok(!b.includes('run together'));
});

test('brief prototype: a feature with only P2/P3 findings waits for build; none is Ready, no Cleanup wave', () => {
  const b = brief(repo({
    '.cto.json': '{"stage":"prototype"}',
    'docs/cto_jev/features/a/TASKS.md': '- [ ] A-1 (P2) Review finding (wave A-0): one (files: src/a1/)\n- [ ] A-2 (P3) Review finding (wave A-0): two (files: src/a2/)\n',
  })).join('\n');
  assert.match(b, /^Ready · none/m, 'no finding is Ready in prototype');
  assert.match(b, /^Waiting · findings · 2$/m);
  assert.match(b, /^  A-1\s+P2 Review finding \(wave A-0\): one\s+waits for build$/m);
  assert.match(b, /^  A-2\s+P3 Review finding \(wave A-0\): two\s+waits for build$/m);
  assert.ok(!b.includes('Cleanup wave'), 'prototype runs no cleanup wave');
});

// FLOW-95: the older prototype Waiting test used the same TASKS.md; its Stage and Ready assertions moved here.
test('brief prototype: a normal task beside a P2 finding holds the finding as waiting for build; the Stage line says so', () => {
  const b = brief(repo({
    '.cto.json': '{"stage":"prototype"}',
    'docs/cto_jev/features/a/TASKS.md': '- [ ] A-1 List UI (files: src/a1/)\n- [ ] A-2 (P2) Review finding (wave UI-1): tidy (files: src/a2/)\n',
  })).join('\n');
  assert.match(b, /^Stage {9}prototype: get the main path running.*P2\/P3 review findings wait for build/m);
  assert.doesNotMatch(b, /even when listed Ready/, 'FLOW-94: a finding below P1 is never listed Ready in prototype');
  assert.match(b, /^Ready · 1$/m, 'only the normal task is Ready');
  assert.match(b, /^Waiting · findings · 1$/m);
  assert.match(b, /^  A-2\s+P2 Review finding \(wave UI-1\): tidy\s+waits for build$/m);
  assert.ok(!b.includes('Cleanup wave'));
});

test('brief prototype: a (P1) finding stays Ready and is not waiting for build', () => {
  const b = brief(repo({
    '.cto.json': '{"stage":"prototype"}',
    'docs/cto_jev/features/a/TASKS.md': '- [ ] A-1 (P1) Review finding (wave A-0): crash on empty list (files: src/a1/)\n',
  })).join('\n');
  assert.match(b, /^Ready · 1/m);
  assert.match(b, /^  A-1\s+P1 Review finding \(wave A-0\): crash on empty list\s+files src\/a1\/  accept: -/m);
  assert.ok(!b.includes('Waiting ·'), 'a P1 finding never waits');
  assert.ok(!b.includes('Cleanup wave'));
});

test('brief without docs/cto_jev/features has no flow section; an empty flow asks for tasks', () => {
  const plain = brief(repo({ 'PLAN.md': '- [ ] add retry\n', 'docs/cto_jev/PRODUCT.md': 'x: unknown\n' })).join('\n');
  assert.ok(!/Features ·|Ready ·|Unknown fields/.test(plain));
  assert.match(plain, /^Open plan items · PLAN\.md 1 · 1 unchecked\n  - \[ \] add retry$/m);

  const empty = brief(repo({ 'docs/cto_jev/features/billing/CONCEPT.md': 'Status: draft\n' })).join('\n');
  assert.match(empty, /^Features · 1 · 1 planned · sign-off pending: billing \(concept draft\)$/m);
  assert.match(empty, /^Ready · none · add tasks to docs\/cto_jev\/features\/<slug>\/TASKS\.md$/m);
  assert.ok(!empty.includes('Blocked'));
});

test('brief shows Stage only for a prototype; a missing or unknown stage is build', () => {
  const stage = (cfg: string) => brief(repo({ '.cto.json': cfg })).find((l) => l.startsWith('Stage'));
  assert.match(stage('{"stage":"prototype"}') ?? '', /^Stage {9}prototype: get the main path running.*P2\/P3 review findings wait for build/);
  assert.equal(stage('{}'), undefined);
  assert.equal(stage('{"stage":"Prototype"}'), undefined);
  const root = mkdtempSync(join(tmpdir(), 'cto-stage-'));
  for (const [raw, want] of [['{"stage":"prototype"}', 'prototype'], ['{"stage":"build"}', 'build'], ['{}', 'build'], ['{"stage":1}', 'build'], ['{"stage":null}', 'build'], ['not json', 'build']] as const) {
    writeFileSync(join(root, '.cto.json'), raw);
    assert.equal(loadConfig(root).stage, want, raw);
  }
});

const F = 'docs/cto_jev/features';
const SPEC = 'Status: approved\n## Interface\n## Constraints\n## Internals\n';
const CONCEPT = 'Status: approved\n## 目的\nWhy\n';
const PRODUCT = ['一句話', '使用者角色', '怎麼賺錢', '方案與限制', '不做的事', '設計約束'].map((h) => `## ${h}\nx\n`).join('');

test('flowIssues: missing feature files, orphan src dirs, missing headings; brief places the section after Blocked', () => {
  const root = repo({
    'src/billing/index.ts': '',
    'src/orphan/index.ts': '',
    'src/index.ts': '',
    'docs/cto_jev/PRODUCT.md': PRODUCT.replace('## 怎麼賺錢\nx\n', ''),
    [`${F}/billing/CONCEPT.md`]: CONCEPT,
    [`${F}/billing/SPEC.md`]: SPEC.replace('## Constraints\n', ''),
    [`${F}/billing/TASKS.md`]: [
      '- [ ] BILL-1 Invoices',
      '  - [ ] BILL-1.1 Schema (files: src/billing/)',
      '  - [ ] BILL-1.2 Webhook (after: BILL-1.1) (files: src/billing/hooks/, src/billing/)',
      '',
    ].join('\n'),
  });
  assert.deepEqual(flowIssues(root), [
    'features/billing: missing REVIEW.md',
    'src/orphan/ belongs to no feature',
    'features/billing/SPEC.md: missing heading ## Constraints',
    'PRODUCT.md: missing heading ## 怎麼賺錢',
  ], 'a task whose (files:) do not exist yet is not an issue');
  const b = brief(root).join('\n');
  assert.match(b, /^Flow issues · 4\n  features\/billing: missing REVIEW\.md\n/m);
  assert.ok(b.indexOf('Blocked · 1') < b.indexOf('Flow issues ·'), 'after Blocked');
  assert.ok(b.indexOf('Flow issues ·') < b.indexOf('Failures in the last'), 'before the tail');
});

test('flowIssues: open e2e or manual tasks in a feature whose SPEC has no ## Acceptance; done tasks, unit-tested tasks and a SPEC with scenarios are fine', () => {
  const tasks = (accept: string, box = ' ') => `- [${box}] UI-1 Screen (files: src/ui/)\n      驗收: ${accept}\n`;
  const issues = (files: Record<string, string>) => flowIssues(repo({ 'src/ui/x.ts': '', [`${F}/ui/CONCEPT.md`]: CONCEPT, [`${F}/ui/REVIEW.md`]: '', ...files }));
  const ISSUE = 'features/ui/SPEC.md: open user-facing tasks but no ## Acceptance scenarios to test';
  for (const accept of ['npx playwright test e2e/ui/', 'pnpm test:e2e e2e/ui', 'manual: the list @ /ui']) {
    assert.ok(issues({ [`${F}/ui/SPEC.md`]: SPEC, [`${F}/ui/TASKS.md`]: tasks(accept) }).includes(ISSUE), accept);
  }
  assert.ok(!issues({ [`${F}/ui/SPEC.md`]: SPEC, [`${F}/ui/TASKS.md`]: tasks('npx playwright test e2e/ui/', 'x') }).includes(ISSUE), 'a done task');
  assert.ok(!issues({ [`${F}/ui/SPEC.md`]: SPEC, [`${F}/ui/TASKS.md`]: tasks('npm test -- ui') }).includes(ISSUE), 'a unit-tested task');
  for (const accept of ['manual-check.sh', 'bash scripts/manual-check.sh']) {
    assert.ok(!issues({ [`${F}/ui/SPEC.md`]: SPEC, [`${F}/ui/TASKS.md`]: tasks(accept) }).includes(ISSUE), `not user-facing: ${accept}`);
  }
  for (const accept of ['npm run test:e2e', 'npm run test-e2e', 'pnpm e2e-ci', '`manual`: the list @ /ui']) {
    assert.ok(issues({ [`${F}/ui/SPEC.md`]: SPEC, [`${F}/ui/TASKS.md`]: tasks(accept) }).includes(ISSUE), `user-facing: ${accept}`);
  }
  assert.ok(!issues({ [`${F}/ui/SPEC.md`]: `${SPEC}## Acceptance\n- a scenario\n`, [`${F}/ui/TASKS.md`]: tasks('npx playwright test e2e/ui/') }).includes(ISSUE), 'a SPEC with scenarios');
});

test('flowIssues: test files outside every feature folder (e2e/ root, flat e2e/tests/) ask whether to split them; helpers, split tests and e2e_folders false are quiet', () => {
  const base = { 'src/ui/x.ts': '', [`${F}/ui/CONCEPT.md`]: CONCEPT, [`${F}/ui/SPEC.md`]: SPEC, [`${F}/ui/TASKS.md`]: '- [ ] UI-1 Screen (files: src/ui/)\n', [`${F}/ui/REVIEW.md`]: '' };
  const loose = (files: Record<string, string>) => flowIssues(repo({ ...base, ...files })).filter((l) => l.startsWith('e2e/'));
  assert.deepEqual(loose({ 'e2e/ui-list.spec.ts': '', 'e2e/smoke.test.js': '', 'e2e/fixtures.ts': '', 'e2e/ui/edit.spec.ts': '' }),
    ["e2e/: 2 test files not in a feature folder (smoke.test.js, ui-list.spec.ts): ask in the run's final report menu, never mid-run, whether to split them into e2e/<feature slug>/"]);
  assert.match(loose({ 'e2e/a.spec.ts': '', 'e2e/b.spec.ts': '', 'e2e/c.spec.ts': '', 'e2e/d.cy.tsx': '' })[0], /^e2e\/: 4 test files .*\(a\.spec\.ts, b\.spec\.ts, c\.spec\.ts, …\)/);
  assert.deepEqual(loose({ 'e2e/fixtures.ts': '', 'e2e/ui/edit.spec.ts': '', 'e2e/platform/smoke.spec.ts': '' }), [], 'split: only helpers in the root');
  assert.deepEqual(loose({}), [], 'no e2e/ at all');
  assert.deepEqual(loose({ 'e2e/tests/login.spec.ts': '', 'e2e/specs/cart.spec.ts': '', 'e2e/fixtures/app/src/util.test.ts': '', 'e2e/ui/deep/edit.spec.ts': '', 'e2e/.output/trace.spec.ts': '', 'e2e/node_modules/a.spec.js': '', 'e2e/helpers/page.ts': '' }),
    ["e2e/: 2 test files not in a feature folder (specs/cart.spec.ts, tests/login.spec.ts): ask in the run's final report menu, never mid-run, whether to split them into e2e/<feature slug>/"], 'a spec in a folder under e2e/ is flagged; feature folders, dot folders, node_modules, fixtures and helpers are not');
  assert.deepEqual(loose({ 'e2e/tests/auth/login.spec.ts': '' }), ["e2e/: 1 test file not in a feature folder (tests/auth/login.spec.ts): ask in the run's final report menu, never mid-run, whether to split them into e2e/<feature slug>/"], 'a spec two folders down is flagged');
  assert.match(loose({ 'e2e/UI/edit.spec.ts': '' }).join('\n'), /\(UI\/edit\.spec\.ts\)/, 'e2e/UI/ is not the folder of feature ui: a wave runs e2e/ui/, so it is reported for the rename');
  assert.deepEqual(loose({ 'e2e/tests/fixtures/x.spec.ts': '' }), [], 'a fixtures folder is skipped at any depth');
  assert.deepEqual(loose({ 'e2e/ui-list.spec.ts': '', '.cto.json': '{"e2e_folders": false}' }), [], 'the user chose to keep them flat');
  const split = (box: string, text = 'Split the end-to-end tests into feature folders') => ({ 'e2e/ui-list.spec.ts': '', [`${F}/platform/TASKS.md`]: `- [${box}] PLAT-1 ${text} (seq) (files: e2e/, playwright.config.ts)\n` });
  assert.deepEqual(loose(split(' ')), [], 'the user said yes and the split task is open: not asked again');
  assert.deepEqual(loose(split(' ', '(P2) Split the end-to-end tests into feature folders')), [], 'a priority tag before the title still counts');
  assert.equal(loose(split('x')).length, 1, 'a done split task that left tests in the root is flagged again');
  assert.equal(loose(split(' ', '(P2) Review finding (wave UI-1): tidy the tree card')).length, 1, 'another open task owning e2e/ does not silence it');
  assert.equal(loose(split(' ', '(P2) Review finding (wave PLAT-1): Split the end-to-end tests into feature folders left smoke in the root')).length, 1, 'a finding that only quotes the title does not silence it');
});

test('flowIssues: a clean flow yields nothing, a long list is capped at 12 lines', () => {
  const clean = repo({
    'src/billing/index.ts': '',
    'src/index.ts': '',
    'docs/cto_jev/PRODUCT.md': PRODUCT,
    [`${F}/billing/CONCEPT.md`]: CONCEPT,
    [`${F}/billing/SPEC.md`]: SPEC,
    [`${F}/billing/TASKS.md`]: '- [ ] BILL-1 Invoices (files: src/billing/)\n',
    [`${F}/billing/REVIEW.md`]: '',
  });
  assert.deepEqual(flowIssues(clean), []);
  assert.ok(!brief(clean).join('\n').includes('Flow issues'));
  assert.deepEqual(flowIssues(repo({ 'README.md': 'no flow\n' })), []);

  // 15 feature folders holding only a TASKS.md: one "missing" line each.
  const many = repo(Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`${F}/f${String(i + 1).padStart(2, '0')}/TASKS.md`, ''])));
  const issues = flowIssues(many);
  assert.equal(issues.length, 13);
  assert.equal(issues[0], 'features/f01: missing CONCEPT.md, SPEC.md, REVIEW.md');
  assert.equal(issues[12], '… 3 more');
  assert.match(brief(many).join('\n'), /^Flow issues · 15$/m);
});

test('brief Tests line: test lines against code lines, one-decimal ratio, !! in prototype when tests outnumber code', () => {
  const tline = (files: Record<string, string>, cfg = '{}') => brief(repo({ '.cto.json': cfg, ...files })).join('\n');
  const SENT = '  tests outnumber code: the release runs the test audit';
  const PLAN = '  the final report asks whether to turn on test_plan';

  // the last test line has no \n, so it counts: 3 test lines, 2 code lines
  const pair = { 'src/x.ts': 'a\nb\n', 'src/x.test.ts': 'a\nb\nc' };
  assert.match(tline(pair), /^Tests  3 \/ 2 lines \(1\.5×\)$/m);
  assert.ok(tline(pair, '{"stage":"prototype","test_plan":true}').includes(`Tests  3 / 2 lines (1.5×)  !!\n${SENT}\n`));
  assert.ok(!tline(pair, '{"stage":"prototype","test_plan":true}').includes(PLAN), 'test_plan on: no plan sentence');
  assert.ok(tline(pair, '{"stage":"prototype"}').includes(`Tests  3 / 2 lines (1.5×)  !!\n${SENT}\n${PLAN}`), 'test_plan off: the plan sentence too');
  assert.doesNotMatch(tline(pair), /!!/, 'build never gets !!');

  // not rounded: 201 over 200 is over, 200 over 200 is not
  const even = { 'src/c.ts': 'x\n'.repeat(200), 'src/c.test.ts': 'x\n'.repeat(200) };
  assert.match(tline(even, '{"stage":"prototype"}'), /^Tests  200 \/ 200 lines \(1\.0×\)$/m);
  assert.doesNotMatch(tline(even, '{"stage":"prototype"}'), /!!/);
  const over = { 'src/c.ts': 'x\n'.repeat(200), 'src/c.test.ts': `${'x\n'.repeat(200)}y` };
  assert.match(tline(over, '{"stage":"prototype"}'), /^Tests  201 \/ 200 lines \(1\.0×\)  !!$/m);

  // no code lines: no ratio, still !! in prototype
  assert.match(tline({ 'src/c.test.ts': 'x\n' }, '{"stage":"prototype"}'), /^Tests  1 \/ 0 lines  !!$/m);
  assert.match(tline({ 'src/c.test.ts': 'x\n' }), /^Tests  1 \/ 0 lines$/m);

  // no lines on either side: no line at all
  assert.ok(!tline({ 'README.md': 'x\n', 'src/e.test.ts': '' }).split('\n').some((l) => l.startsWith('Tests  ')));

  // helpers under e2e/ and built output are not counted; an untracked file is not either
  assert.match(tline({ 'src/a.ts': 'x\n', 'src/a.test.ts': 'x\n', 'e2e/helpers.ts': 'x\n'.repeat(50), 'dist/a.js': 'x\n'.repeat(9) }), /^Tests  1 \/ 1 lines \(1\.0×\)$/m);
  const root = repo({ 'src/a.ts': 'x\n' });
  writeFileSync(join(root, 'src/u.test.ts'), 'x\n'.repeat(99));
  assert.match(brief(root).join('\n'), /^Tests  0 \/ 1 lines \(0\.0×\)$/m, 'untracked files are not counted');
});

test('lineCount: \\n count, plus one when the last line has no \\n; empty is 0; missing file is 0', () => {
  const count = (body: string) => {
    const f = join(mkdtempSync(join(tmpdir(), 'cto-lines-')), 'f.txt'); // a plain file: lineCount needs no git
    writeFileSync(f, body);
    return lineCount(f);
  };
  assert.equal(count(''), 0);
  assert.equal(count('a'), 1);
  assert.equal(count('a\n'), 1);
  assert.equal(count('a\nb'), 2);
  assert.equal(count('\n'), 1);
  assert.equal(count('\n\n'), 2);
  assert.equal(count('a\n\nb\n'), 3);
  assert.equal(count('x\n'.repeat(500_000) + 'y'), 500_001, 'a multi-megabyte file: the indexOf loop finds every \\n');
  assert.equal(lineCount(join(tmpdir(), 'cto-no-such-file-' + Date.now())), 0);
});

test('brief passes lang down: the zh-TW Tests sentence shows only when asked for zh-TW', () => {
  const root = repo({ '.cto.json': '{"stage":"prototype","test_plan":true}', 'src/x.ts': 'a\n', 'src/x.test.ts': 'a\nb\n' });
  assert.ok(brief(root, Date.now(), 'zh-TW').includes('  測試比程式碼多，release 時跑測試稽核'));
  assert.ok(brief(root).includes('  tests outnumber code: the release runs the test audit'));
});

test('brief Tests line: over 3000 test and code files it counts files and reads none', () => {
  const files = Object.fromEntries(Array.from({ length: 3001 }, (_, i) => [`src/t${i}.test.ts`, 'x\n']));
  const b = brief(repo({ ...files, 'src/c.ts': 'x\n', '.cto.json': '{"stage":"prototype"}' })).join('\n');
  assert.match(b, /^Tests  3001 \/ 1 files  !!$/m);
  assert.ok(!/^Tests .* lines/m.test(b));
});

test('flowIssues: test_plan on, an open command-accepted task and no ## Tests in its SPEC is an issue; a heading alone, manual-only, done tasks or test_plan off are not', () => {
  const plan = (spec: string, task: string, cfg = '{"test_plan":true}', lang: 'en' | 'zh-TW' = 'en') => flowIssues(repo({
    '.cto.json': cfg, 'src/ui/x.ts': '', [`${F}/ui/CONCEPT.md`]: CONCEPT, [`${F}/ui/SPEC.md`]: spec, [`${F}/ui/TASKS.md`]: task, [`${F}/ui/REVIEW.md`]: '',
  }), lang);
  const MISSING = 'features/ui/SPEC.md: no ## Tests, but open tasks have command acceptance; plan the test files first';
  const cmd = '- [ ] UI-1 Screen (files: src/ui/)\n      accept: npm test -- ui\n';
  assert.ok(plan(SPEC, cmd).includes(MISSING));
  assert.ok(plan(SPEC, cmd, '{"test_plan":true}', 'zh-TW').includes('features/ui/SPEC.md 沒有 ## Tests，但有未勾的 task 用指令驗收；先寫測試規劃'), 'zh-TW text');
  assert.ok(!plan(`${SPEC}## Tests\n`, cmd).includes(MISSING), 'a heading alone counts as present');
  assert.ok(!plan(SPEC, cmd, '{}').includes(MISSING), 'test_plan off');
  assert.ok(!plan(SPEC, '- [ ] UI-1 Screen (files: src/ui/)\n      accept: manual: the list @ /ui\n').includes(MISSING), 'manual only');
  assert.ok(!plan(SPEC, '- [x] UI-1 Screen (files: src/ui/)\n      accept: npm test -- ui\n').includes(MISSING), 'all ticked');
  assert.ok(!plan(SPEC, '- [ ] UI-1 Screen (files: src/ui/)\n').includes(MISSING), 'no acceptance line');
});

const RELEASE_AT = '2026-12-08T12:00:00 +0000';
const REVIEWS = '## 2026-12-09 · wave X\n- Round 1: P1 1, P2 2, P3 0\n- Round 2: P1 0, P2 0, P3 1\n';
const FLOW_LINE = 'Flow since v1.0.0 · 1 reviews · per review: rounds 2.0 · P1 1.0 · P2+P3 3.0 · left 0.0 · long turns 0.0';

/** A repo whose one commit is dated `at` and tagged `tag` when given: the flow windows read both dates. */
const datedRepo = (files: Record<string, string>, at: string, tag?: string) => {
  const root = mkdtempSync(join(tmpdir(), 'cto-brief-'));
  cpSync(gitTemplate, root, { recursive: true });
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), body);
  }
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: root, env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } });
  git('add', '.');
  git('commit', '-qm', 'init');
  if (tag) git('tag', tag);
  return root;
};

test('brief prints the Flow line after Flow issues and before Open plan items, windowed by the last release tag', () => {
  const b = brief(datedRepo({ 'PLAN.md': '- [ ] add retry\n', [`${F}/f/REVIEW.md`]: REVIEWS }, RELEASE_AT, 'v1.0.0')).join('\n');
  assert.match(b, /^Flow issues · /m);
  assert.ok(b.includes(FLOW_LINE), b);
  assert.ok(b.indexOf('Flow issues · ') < b.indexOf(FLOW_LINE), 'after Flow issues');
  assert.ok(b.indexOf(FLOW_LINE) < b.indexOf('Open plan items · '), 'before Open plan items');
});

test('brief Flow line without a tag: the window is the last 14 days', () => {
  const now = new Date(2026, 11, 20, 12).getTime();
  const b = brief(datedRepo({ [`${F}/f/REVIEW.md`]: '## 2026-12-10 · wave X\n- Round 1: P1 1, P2 2, P3 0\n- Round 2: P1 0, P2 0, P3 1\n' }, RELEASE_AT), now).join('\n');
  assert.ok(b.includes(FLOW_LINE.replace('since v1.0.0', 'last 14 days')), b);
});

test('brief has no Flow line without docs/cto_jev/, nor when no review and no long turn falls in this release', () => {
  const plain = brief(datedRepo({ 'PLAN.md': '- [ ] add retry\n' }, RELEASE_AT, 'v1.0.0')).join('\n');
  assert.doesNotMatch(plain, /^Flow (since|last)/m);
  const quiet = brief(datedRepo({ [`${F}/f/TASKS.md`]: '' }, RELEASE_AT, 'v1.0.0')).join('\n');
  assert.doesNotMatch(quiet, /^Flow (since|last)/m);
});

test('brief Flow line: a long turn in this release with no review shows dashes; an unreadable REVIEW.md hides only the Flow line', () => {
  const turn = Date.parse('2026-12-09T10:00:00Z');
  const withTurn = brief(datedRepo({ [`${F}/f/TASKS.md`]: '', '.cto-brain.json': JSON.stringify({ turn_warnings: [turn] }) }, RELEASE_AT, 'v1.0.0')).join('\n');
  assert.ok(withTurn.includes('Flow since v1.0.0 · 0 reviews · per review: rounds - · P1 - · P2+P3 - · left - · long turns -'), withTurn);
  const broken = brief(datedRepo({ [`${F}/f/REVIEW.md/x`]: 'x\n', 'PLAN.md': '- [ ] add retry\n' }, RELEASE_AT, 'v1.0.0')).join('\n');
  assert.doesNotMatch(broken, /^Flow (since|last)/m);
  assert.match(broken, /^Features · /m, 'the rest of the brief still prints');
});

test('brief Flow line: a wide release (v0.24.10, 12 reviews, two-digit averages, long turns) stays within 120 columns', () => {
  // 12 reviews, each with two rounds: P2+P3 totals 166 (13.8 per review), left items 120 (10.0), 12 long turns (1.0).
  const reviews = Array.from({ length: 12 }, (_, i) => [
    `## 2026-12-09 · wave W${i}`,
    '- Round 1: P1 1, P2 ' + (i < 10 ? 11 : 10) + ', P3 3',
    '- Round 2: P1 0, P2 0, P3 0',
    'Left for the user:',
    ...Array.from({ length: 10 }, (_, n) => `- P2 left item ${n}`),
    '',
  ].join('\n')).join('\n');
  const turn = Date.parse('2026-12-09T10:00:00Z');
  const turns = Array.from({ length: 12 }, (_, i) => turn + i * 60_000);
  const b = brief(datedRepo({ [`${F}/f/REVIEW.md`]: reviews, '.cto-brain.json': JSON.stringify({ turn_warnings: turns }) }, RELEASE_AT, 'v0.24.10')).join('\n');
  const line = b.split('\n').find((l) => l.startsWith('Flow since v0.24.10'));
  assert.ok(line, b);
  assert.equal(line, 'Flow since v0.24.10 · 12 reviews · per review: rounds 2.0 · P1 1.0 · P2+P3 13.8 · left 10.0 · long turns 1.0', b);
  assert.ok(displayWidth(line) <= 120, `${displayWidth(line)} columns: ${line}`);
});

// A UX.md whose 頁面地圖 lists the given page lines (each a "- `/route` 說明" line, with its newline).
const uxDoc = (map: string, status = 'draft') => `Status: ${status}\n## 頁面地圖\n${map}## 主要路徑\n- x\n## 設計原則\n- x\n## 來源\n- \`src/styles/\`\n`;
const CONCEPT_PAGES = 'Status: approved\n## 目的\nWhy\n## 不做的事\n- x\n## 頁面\n- `/orders`\n';

test('flowIssues CONCEPT ## 頁面: a page missing from UX.md ## 頁面地圖 is an issue; a listed page is not; no UX.md means no page check', () => {
  const pageIssues = (ux?: string) => flowIssues(repo({
    'src/billing/index.ts': '',
    [`${F}/billing/CONCEPT.md`]: CONCEPT_PAGES,
    ...(ux === undefined ? {} : { 'docs/cto_jev/UX.md': ux }),
  })).filter((l) => l.includes('CONCEPT.md: page '));
  const MISSING = 'features/billing/CONCEPT.md: page /orders is not in UX.md ## 頁面地圖';
  assert.deepEqual(pageIssues(uxDoc('- `/customers` 客戶列表\n')), [MISSING]);
  assert.deepEqual(pageIssues(uxDoc('- `/customers` 客戶列表\n- `/orders` 訂單\n')), [], 'the map lists /orders');
  assert.deepEqual(pageIssues(undefined), [], 'no UX.md: the CONCEPT pages are not compared');
});

test('flowIssues UX.md 缺標題: a UX.md without one of its four headings is an issue; no UX.md is not', () => {
  const uxIssues = (ux?: string) => flowIssues(repo({
    'src/styles/a.css': '',
    [`${F}/billing/CONCEPT.md`]: CONCEPT,
    ...(ux === undefined ? {} : { 'docs/cto_jev/UX.md': ux }),
  })).filter((l) => l.startsWith('UX.md'));
  const noSources = uxDoc('- `/customers` 客戶列表\n').replace('## 來源\n- `src/styles/`\n', '');
  assert.deepEqual(uxIssues(noSources), ['UX.md: missing heading ## 來源']);
  assert.deepEqual(uxIssues(uxDoc('- `/customers` 客戶列表\n')), [], 'all four headings present');
  assert.deepEqual(uxIssues(undefined), [], 'no UX.md: no issue');
});

test('brief prototype 不列 UX.md 待簽核: build lists UX.md (draft) or (missing) until approved; prototype and no UX.md never list it', () => {
  const pending = (cfg: string | undefined, ux?: string) => brief(repo({
    ...(cfg === undefined ? {} : { '.cto.json': cfg }),
    [`${F}/billing/CONCEPT.md`]: 'Status: approved\n## 目的\nWhy\n',
    ...(ux === undefined ? {} : { 'docs/cto_jev/UX.md': ux }),
  })).join('\n');
  const PROTO = '{"stage":"prototype"}';
  assert.doesNotMatch(pending(PROTO, uxDoc('- `/customers` 客戶列表\n', 'draft')), /UX\.md \(/, 'prototype: draft UX.md is not listed');
  assert.match(pending(undefined, uxDoc('- `/customers` 客戶列表\n', 'draft')), /^Features · 1 · .*sign-off pending: UX\.md \(draft\)$/m, 'build: draft UX.md is listed');
  assert.match(pending(undefined, '## 頁面地圖\n- `/customers` 客戶列表\n'), /UX\.md \(missing\)/, 'build: no Status line is missing');
  assert.doesNotMatch(pending(undefined, uxDoc('- `/customers` 客戶列表\n', 'approved')), /UX\.md \(/, 'build: approved UX.md is not listed');
  assert.doesNotMatch(pending(undefined), /UX\.md \(/, 'build: no UX.md is not listed');
});

const COMP_DESIGN = '## 元件\n- `Button` `src/ui/Button.tsx`\n';

test('flowIssues 元件: a SPEC 元件 name missing from DESIGN.md ## 元件 is an issue; no DESIGN.md or no ## 元件 section means no check', () => {
  const F = 'docs/cto_jev/features';
  const spec = '## Interface\n元件: Button, Tabel\n';
  const tasks = '- [ ] B-1 Page (files: src/b/)\n';
  const issues = flowIssues(repo({ 'DESIGN.md': COMP_DESIGN, [`${F}/B/SPEC.md`]: spec, [`${F}/B/TASKS.md`]: tasks }));
  assert.ok(issues.includes('features/B/SPEC.md: component Tabel is not in DESIGN.md ## 元件'), 'Tabel is not in DESIGN.md');
  assert.ok(!issues.some((i) => i.includes('component Button is not in DESIGN')), 'Button is listed in DESIGN.md');
  const noDesign = flowIssues(repo({ [`${F}/B/SPEC.md`]: spec, [`${F}/B/TASKS.md`]: tasks }));
  assert.ok(!noDesign.some((i) => i.includes('is not in DESIGN.md')), 'no DESIGN.md: no check');
  const noSection = flowIssues(repo({ 'DESIGN.md': '# no section\n', [`${F}/B/SPEC.md`]: spec, [`${F}/B/TASKS.md`]: tasks }));
  assert.ok(!noSection.some((i) => i.includes('is not in DESIGN.md')), 'no ## 元件: no check');
});

test('flowIssues 元件: a done feature whose SPEC 元件: names a component its (files:) never imports is an issue; an open feature or one that imports it is not', () => {
  const F = 'docs/cto_jev/features';
  const build = (box: string, page: string) => repo({
    'DESIGN.md': COMP_DESIGN,
    'src/b/Page.tsx': page,
    [`${F}/B/SPEC.md`]: '## Interface\n元件: Button\n',
    [`${F}/B/TASKS.md`]: `- [${box}] B-1 Page (files: src/b/)\n`,
  });
  const NOT_IMPORTED = 'features/B: component Button is in SPEC 元件: but not imported';
  assert.ok(flowIssues(build('x', 'export const P = 1\n')).includes(NOT_IMPORTED), 'done and not imported');
  assert.ok(!flowIssues(build(' ', 'export const P = 1\n')).includes(NOT_IMPORTED), 'still open: no issue');
  assert.ok(!flowIssues(build('x', "import { Button } from '../ui/Button'\n")).includes(NOT_IMPORTED), 'done and imported');
});
