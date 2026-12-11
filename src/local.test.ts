import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from './brain.js';
import { FLOW_DIR, writeIndex } from './flow.js';
import { t } from './i18n.js';
import { localCommitChecks } from './local.js';

test('flow_signoff: a touched feature with tasks but no approved CONCEPT blocks; unrelated, approved or task-less features do not', () => {
  const root = mkdtempSync(join(tmpdir(), 'cto-'));
  const dir = join(root, FLOW_DIR, 'features', 'perm');
  mkdirSync(dir, { recursive: true });
  const concept = (status: string) => writeFileSync(join(dir, 'CONCEPT.md'), `# perm CONCEPT\n\nStatus: ${status}\n`);
  writeFileSync(join(dir, 'TASKS.md'), '# perm TASKS\n\n- [ ] PERM-1 roles (files: src/x/)\n');
  concept('draft'); // no SPEC.md at all: the commit check never reads it
  writeIndex(root); // the index must be fresh, or flow_index_stale joins the findings
  const sec = (p: string) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n+x\n`;
  const kinds = (d: string) => localCommitChecks(d, loadConfig(root), root, 'feature').map((f) => `${f.kind}${f.block ? '!' : ''}:${f.detail}`);

  assert.deepEqual(kinds(sec('src/x/a.ts')), ['flow_signoff!:perm'], 'a task file scope');
  assert.deepEqual(kinds(sec(`${FLOW_DIR}/features/perm/TASKS.md`)), ['flow_signoff!:perm'], 'the feature folder itself');
  assert.deepEqual(kinds(sec('src/y/b.ts')), [], 'an unrelated commit');
  writeFileSync(join(dir, 'TASKS.md'), '# perm TASKS\n\n- [ ] PERM-1 roles (files: src/x, src/one.ts)\n');
  assert.deepEqual(kinds(sec('src/xy/a.ts')), [], 'a scope without trailing slash does not claim a sibling directory');
  assert.deepEqual(kinds(sec('src/x/a.ts') + sec('src/one.ts')), ['flow_signoff!:perm'], 'the directory itself and a single-file scope');
  writeFileSync(join(dir, 'TASKS.md'), '# perm TASKS\n\n- [ ] PERM-1 roles (files: src\\x, ./src/z/)\n');
  assert.deepEqual(kinds(sec('src/x/a.ts')), ['flow_signoff!:perm'], 'backslash scope');
  assert.deepEqual(kinds(sec('src/z/a.ts')), ['flow_signoff!:perm'], './ scope');
  concept('Approved');
  assert.deepEqual(kinds(sec('src/x/a.ts')), [], 'status is case-insensitive');
  concept('approved');
  assert.deepEqual(kinds(sec('src/x/a.ts')), []);
  rmSync(join(dir, 'CONCEPT.md'));
  assert.deepEqual(kinds(sec('src/x/a.ts')), ['flow_signoff!:perm'], 'missing CONCEPT');
  writeFileSync(join(dir, 'TASKS.md'), '# perm TASKS\n');
  writeIndex(root);
  assert.deepEqual(kinds(sec('src/x/a.ts') + sec(`${FLOW_DIR}/features/perm/TASKS.md`)), [], 'no task ids, nothing to sign off');
});

test('flow_signoff: only CONCEPT.md is signed; a SPEC in any state never blocks', () => {
  const root = mkdtempSync(join(tmpdir(), 'cto-'));
  const dir = join(root, FLOW_DIR, 'features', 'perm');
  mkdirSync(dir, { recursive: true });
  const doc = (name: string, status: string) => writeFileSync(join(dir, name), `# perm\n\nStatus: ${status}\n`);
  writeFileSync(join(dir, 'TASKS.md'), '# perm TASKS\n\n- [ ] PERM-1 roles (files: src/x/)\n');
  doc('SPEC.md', 'approved');
  doc('CONCEPT.md', 'draft');
  writeIndex(root);
  const diff = 'diff --git a/src/x/a.ts b/src/x/a.ts\n--- a/src/x/a.ts\n+++ b/src/x/a.ts\n+x\n';
  const kinds = () => localCommitChecks(diff, loadConfig(root), root, 'feature').map((f) => `${f.kind}${f.block ? '!' : ''}:${f.detail}`);

  assert.deepEqual(kinds(), ['flow_signoff!:perm'], 'SPEC approved, CONCEPT draft');
  doc('CONCEPT.md', 'approved');
  assert.deepEqual(kinds(), [], 'both approved');
  doc('SPEC.md', 'draft');
  assert.deepEqual(kinds(), [], 'a pre-0.12 SPEC left at draft');
  rmSync(join(dir, 'SPEC.md'));
  assert.deepEqual(kinds(), [], 'no SPEC yet');
  rmSync(join(dir, 'CONCEPT.md'));
  assert.deepEqual(kinds(), ['flow_signoff!:perm'], 'CONCEPT missing');

  assert.equal(t('en', 'local_flow_signoff', { detail: 'perm' }),
    '[cto] perm has a TASKS.md but CONCEPT.md is not Status: approved. No sign-off, no work: send the user a Review handoff, or remove TASKS.md.');
  assert.match(t('zh-TW', 'local_flow_signoff', { detail: 'perm' }), /^\[cto\] perm 已經有 TASKS\.md，但 CONCEPT\.md 還不是 Status: approved/);
});

test('flow_index_stale / flow_dangling_after: warn only on commits that touch the index inputs or the TASKS.md with the bad id', () => {
  const root = mkdtempSync(join(tmpdir(), 'cto-'));
  const dir = join(root, FLOW_DIR, 'features', 'perm');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SPEC.md'), '# perm SPEC\n\nStatus: approved\n');
  writeFileSync(join(dir, 'CONCEPT.md'), '# perm CONCEPT\n\nStatus: approved\n');
  const tasksMd = `${FLOW_DIR}/features/perm/TASKS.md`;
  writeFileSync(join(root, tasksMd), '# perm TASKS\n\n- [ ] PERM-1 roles (files: src/x/)\n- [ ] PERM-2 scopes (after: NOPE-1)\n');
  const sec = (p: string) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n+x\n`;
  const kinds = (d: string) => localCommitChecks(d, loadConfig(root), root, 'feature').map((f) => `${f.kind}${f.block ? '!' : ''}:${f.detail}`);

  assert.deepEqual(kinds(sec(tasksMd)), [`flow_index_stale:${FLOW_DIR}/INDEX.md`, 'flow_dangling_after:PERM-2 → NOPE-1'], 'INDEX missing, TASKS.md touched');
  assert.deepEqual(kinds(sec('src/x/a.ts')), [], 'stale index, but the commit changes none of its inputs');
  writeIndex(root);
  assert.deepEqual(kinds(sec(tasksMd) + sec(`${FLOW_DIR}/INDEX.md`)), ['flow_dangling_after:PERM-2 → NOPE-1'], 'index regenerated and committed along');
  assert.deepEqual(kinds(sec(`${FLOW_DIR}/features/other/TASKS.md`)), [], 'dangling id lives in a TASKS.md this diff does not touch');
  writeFileSync(join(root, tasksMd), '# perm TASKS\n\n- [ ] PERM-1 roles (files: src/x/)\n- [ ] PERM-1 again\n');
  writeIndex(root);
  assert.deepEqual(kinds(sec(tasksMd) + sec(`${FLOW_DIR}/INDEX.md`)), ['flow_duplicate_id:PERM-1'], 'duplicate id in a touched TASKS.md');
  writeFileSync(join(root, tasksMd), '# perm TASKS\n\n- [ ] PERM-1 badge\n      驗收: manual\n- [ ] PERM-2 list\n      驗收: manual: 375px 不橫向捲動 @ http://localhost:3000/list\n- [x] PERM-3 old\n      accept: manual\n- [ ] PERM-4 api\n      accept: `npm test`\n- [ ] PERM-5 logo\n      accept: `manual`\n');
  writeIndex(root);
  assert.deepEqual(kinds(sec(tasksMd) + sec(`${FLOW_DIR}/INDEX.md`)), ['flow_manual_bare:PERM-1', 'flow_manual_bare:PERM-5'], 'open manual tasks that do not say what to look at, in backticks too');
  assert.deepEqual(kinds(sec('src/x/a.ts')), [], 'only when the commit touches that TASKS.md');
  assert.match(t('zh-TW', 'local_flow_manual_bare', { detail: 'PERM-1' }), /^\[cto\] PERM-1：驗收行只寫 manual/);
});

test('flow_interface: warn when a SPEC diff touches the ## Interface section, naming the features that depend on it', () => {
  const root = mkdtempSync(join(tmpdir(), 'cto-'));
  const feat = (slug: string, tasks: string) => {
    const dir = join(root, FLOW_DIR, 'features', slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SPEC.md'), `# ${slug} SPEC\n\nStatus: approved\n\n## Interface\n\n- a\n\n## Constraints\n\n- b\n\n## Internals\n\n- c\n`);
    writeFileSync(join(dir, 'CONCEPT.md'), `# ${slug} CONCEPT\n\nStatus: approved\n`);
    writeFileSync(join(dir, 'TASKS.md'), `# ${slug} TASKS\n\n${tasks}`);
  };
  feat('perm', '- [ ] PERM-1 roles (files: src/x/)\n');
  feat('cust', '- [ ] CUST-1 list (after: PERM-1)\n');
  writeIndex(root);
  const diff = (slug: string, hunk: string) => {
    const p = `${FLOW_DIR}/features/${slug}/SPEC.md`;
    return `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n${hunk}`;
  };
  const kinds = (d: string) => localCommitChecks(d, loadConfig(root), root, 'feature').map((f) => `${f.kind}${f.block ? '!' : ''}:${f.detail}`);

  assert.deepEqual(kinds(diff('perm', '@@ -5,3 +5,4 @@\n ## Interface\n \n+- new export\n - a\n')), ['flow_interface:perm → cust'], 'heading as context line');
  assert.deepEqual(kinds(diff('perm', '@@ -13,3 +13,4 @@\n ## Internals\n \n+- new export\n - c\n')), [], 'same change under Internals');
  assert.deepEqual(kinds(diff('perm', '@@ -5,3 +5,4 @@\n ## Interface\n \n-- a\n ## Constraints\n+- new rule\n')), ['flow_interface:perm → cust'], 'removal counts; later section does not reset the finding');
  // Line 7 is `- a` under Interface; no heading in the hunk and git's header names none for markdown.
  assert.deepEqual(kinds(diff('perm', '@@ -7,1 +7,2 @@ Status: approved\n - a\n+- new export\n')), ['flow_interface:perm → cust'], 'edit below the heading, heading not in the hunk');
  assert.deepEqual(kinds(diff('perm', '@@ -11,1 +11,2 @@ Status: approved\n - b\n+- new rule\n')), [], 'same shape under Constraints');
  assert.deepEqual(kinds(diff('cust', '@@ -5,3 +5,4 @@\n ## Interface\n \n+- new export\n - a\n')), [], 'no feature depends on cust: nobody to warn');
  const p = `${FLOW_DIR}/features/perm/SPEC.md`;
  assert.deepEqual(kinds(`diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,3 @@\n+## Interface\n+\n+- a\n`), [], 'a new SPEC has no previous Interface');
  assert.match(t('en', 'local_flow_interface', { detail: 'a → b' }), /^\[cto\] a → b: the SPEC's Interface changed/);
});

test('test_unplanned: a new or renamed test file no SPEC plans warns, only with test_plan on, at most 5 paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'cto-'));
  const dir = join(root, FLOW_DIR, 'features', 'chart');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SPEC.md'), '# chart SPEC\n\n## Tests\n\n- `src/a.test.ts`\n- `test/chart/`\n- `e2e/login.spec.ts`\n\nAssumed: none\n');
  const added = (p: string) => `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1 @@\n+x\n`;
  const kinds = (d: string, cfgJson?: string) => {
    if (cfgJson) writeFileSync(join(root, '.cto.json'), cfgJson);
    return localCommitChecks(d, loadConfig(root), root, 'feature').map((f) => `${f.kind}${f.block ? '!' : ''}:${f.detail}`);
  };
  const on = '{"test_plan": true}';

  assert.deepEqual(kinds(added('src/b.test.ts')), [], 'test_plan off (no .cto.json): not checked');
  assert.deepEqual(kinds(added('src/b.test.ts'), '{"test_plan": false}'), [], 'test_plan false: not checked');
  assert.deepEqual(kinds(added('src/b.test.ts'), on), ['test_unplanned:src/b.test.ts'], 'a new test file no SPEC plans');
  const emptyNew = 'diff --git a/src/b.test.ts b/src/b.test.ts\nnew file mode 100644\nindex 0000000..e69de29\n';
  assert.deepEqual(kinds(emptyNew), ['test_unplanned:src/b.test.ts'], 'an empty new test file has no --- /dev/null line but is still new');
  assert.deepEqual(kinds(added('src/a.test.ts')), [], 'exact planned path');
  assert.deepEqual(kinds(added('test/chart/x.test.ts') + added('test/chart/deep/y.test.ts')), [], 'planned folder at any depth');
  assert.deepEqual(kinds(added('test/setup.ts')), [], 'a helper is not a test file');
  const modified = 'diff --git a/src/b.test.ts b/src/b.test.ts\n--- a/src/b.test.ts\n+++ b/src/b.test.ts\n@@ -1 +1 @@\n-x\n+y\n';
  assert.deepEqual(kinds(modified), [], 'an edit to an existing file is not new');
  const renamed = 'diff --git a/e2e/login.spec.ts b/e2e/auth/login.spec.ts\nsimilarity index 100%\nrename from e2e/login.spec.ts\nrename to e2e/auth/login.spec.ts\n';
  assert.deepEqual(kinds(renamed), ['test_unplanned:e2e/auth/login.spec.ts'], 'a rename counts as new at its new path');
  const six = ['src/c1.test.ts', 'src/c2.test.ts', 'src/c3.test.ts', 'src/c4.test.ts', 'src/c5.test.ts', 'src/c6.test.ts'].map(added).join('');
  assert.equal(kinds(six).length, 5, 'at most 5 paths listed');
  assert.match(t('en', 'local_test_unplanned', { detail: 'a.test.ts' }), /^\[cto\] a\.test\.ts: a test file no SPEC's ## Tests plans/);
  assert.match(t('zh-TW', 'local_test_unplanned', { detail: 'a.test.ts' }), /^\[cto\] a\.test\.ts 是測試檔，但沒有任何 SPEC/);
  writeFileSync(join(dir, 'SPEC.md'), '# chart SPEC\n\n## Tests\n\n- `e2e/`\n\nAssumed: none\n');
  assert.deepEqual(kinds(renamed), [], 'a plan that lists the folder covers a rename into it');
});

const UX_MD = '# UX\n\nStatus: draft\n\n## 頁面地圖\n\n- `/customers` 客戶列表\n\n## 主要路徑\n\n- 建立客戶\n\n## 設計原則\n\n- 先看資料\n\n## 來源\n\n- `src/styles/`\n';
const plainSection = (p: string) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n+x\n`;
const designRoot = (ux: string | null = UX_MD, cfg?: string) => {
  const root = mkdtempSync(join(tmpdir(), 'cto-'));
  if (ux !== null) { mkdirSync(join(root, FLOW_DIR), { recursive: true }); writeFileSync(join(root, FLOW_DIR, 'UX.md'), ux); }
  if (cfg) writeFileSync(join(root, '.cto.json'), cfg);
  return root;
};
const driftOf = (root: string, diff: string) => localCommitChecks(diff, loadConfig(root), root, 'feature').filter((f) => f.kind === 'design_drift');
const driftKinds = (root: string, diff: string) => driftOf(root, diff).map((f) => `${f.kind}${f.block ? '!' : ''}:${f.detail}`);

test('design_drift: build, a 來源 path changed, UX.md and DESIGN.md untouched: warns with block false', () => {
  const root = designRoot();
  const found = driftOf(root, plainSection('src/styles/tokens.css'));
  assert.deepEqual(found.map((f) => `${f.kind}:${f.detail}`), ['design_drift:src/styles/tokens.css']);
  assert.equal(found[0].block, false);
});

test('design_drift: a DESIGN.md change in the same commit (any of the three paths) clears it', () => {
  const root = designRoot();
  const code = plainSection('src/styles/tokens.css');
  for (const doc of ['DESIGN.md', 'docs/DESIGN.md', 'docs/cto_jev/DESIGN.md']) {
    assert.deepEqual(driftKinds(root, code + plainSection(doc)), [], doc);
  }
});

test('design_drift: a UX.md change in the same commit clears it', () => {
  const root = designRoot();
  assert.deepEqual(driftKinds(root, plainSection('src/styles/tokens.css') + plainSection(`${FLOW_DIR}/UX.md`)), []);
});

test('design_drift: prototype never warns', () => {
  const root = designRoot(UX_MD, '{"stage": "prototype"}');
  assert.deepEqual(driftKinds(root, plainSection('src/styles/tokens.css')), []);
});

test('design_drift: a file whose name only starts like a 來源 folder is not in scope', () => {
  const root = designRoot();
  assert.deepEqual(driftKinds(root, plainSection('src/stylesheet.ts')), []);
});

test('design_drift: no UX.md means no warning', () => {
  const root = designRoot(null);
  assert.deepEqual(driftKinds(root, plainSection('src/styles/tokens.css')), []);
});

test('design_drift: 4 files list the first 3 then …; 3 files list all 3 with no …', () => {
  const root = designRoot();
  const four = ['a', 'b', 'c', 'd'].map((x) => plainSection(`src/styles/${x}`)).join('');
  assert.deepEqual(driftKinds(root, four), ['design_drift:src/styles/a, src/styles/b, src/styles/c, …']);
  const three = ['a', 'b', 'c'].map((x) => plainSection(`src/styles/${x}`)).join('');
  assert.deepEqual(driftKinds(root, three), ['design_drift:src/styles/a, src/styles/b, src/styles/c']);
});

test('design_drift: zh-TW and en messages carry the detail and the required wording', () => {
  const zh = t('zh-TW', 'local_design_drift', { detail: 'src/styles/a' });
  assert.match(zh, /^\[cto\] src\/styles\/a /);
  for (const w of ['哪一邊對', '重簽', '這次不擋']) assert.ok(zh.includes(w), w);
  const en = t('en', 'local_design_drift', { detail: 'src/styles/a' });
  assert.match(en, /^\[cto\] src\/styles\/a /);
  for (const w of ['which side is right', 'needs you to sign again', 'not blocking']) assert.ok(en.includes(w), w);
});
