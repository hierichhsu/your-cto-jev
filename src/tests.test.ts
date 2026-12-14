import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadBrain, loadConfig } from './brain.js';
import { isCodeFile, isPlanned, isTestFile, openFindings, parsePlan, readPlans, relatedPairs, rerunAcceptance, renderTests, runTests, screenTests, specParts, testFiles, unplannedTests, type Plan } from './tests.js';

process.env.APPDATA = mkdtempSync(join(tmpdir(), 'cto-home-')); // never read the user's real keys and prefs
process.env.GIT_CONFIG_GLOBAL = join(mkdtempSync(join(tmpdir(), 'cto-gitconfig-')), 'gitconfig');
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.OPENROUTER_API_KEY = 'k';
const ctx = () => ({ brain: loadBrain(mkdtempSync(join(tmpdir(), 'cto-brain-'))), lang: 'en' as const, timeoutMs: 1000, notices: new Set<string>() });
const noul = (v: number) => ({ type: 'noul', noul: v });

// git init runs once per template; each repo copies it, since a git spawn costs ~85 ms on Windows and a copy ~20 ms
const initTemplate = (() => { const d = mkdtempSync(join(tmpdir(), 'cto-tests-tpl-')); execFileSync('git', ['init', '-q'], { cwd: d }); return d; })();
const mainTemplate = (() => {
  const d = mkdtempSync(join(tmpdir(), 'cto-tests-main-'));
  execFileSync('git', ['init', '-q'], { cwd: d });
  execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: d });
  return d;
})();

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'cto-tests-'));
  cpSync(initTemplate, root, { recursive: true });
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), text); }
  execFileSync('git', ['add', '-A'], { cwd: root });
  return root;
}

test('cto tests: test files get the feature named by a folder; related pairs are same-folder stem plus suffix', () => {
  const root = repo({
    'docs/cto_jev/features/chart/SPEC.md': '## Acceptance\n- x\n',
    'apps/api/test/chart/windows.test.ts': '', 'apps/api/test/chart/windows-hardening.test.ts': '',
    'apps/api/test/smoke.test.ts': '', 'e2e/chart/flow.spec.ts': '', 'node_modules/x/a.test.js': '', 'src/util.ts': '',
  });
  assert.deepEqual(testFiles(root).map((f) => `${f.file}:${f.feature ?? '-'}`).sort(), [
    'apps/api/test/chart/windows-hardening.test.ts:chart', 'apps/api/test/chart/windows.test.ts:chart', 'apps/api/test/smoke.test.ts:-', 'e2e/chart/flow.spec.ts:chart',
  ]);
  assert.deepEqual(relatedPairs(['t/windows.test.ts', 't/windows-hardening.test.ts', 't/window-jobs.test.ts', 'u/windows-x.test.ts', 't/auth.test.ts', 't/authz.test.ts']),
    [['t/windows.test.ts', 't/windows-hardening.test.ts']], 'not window-jobs (no shared stem), not another folder, not authz');
});

test('cto tests: a SPEC too big to send keeps its headings and the lines that share words with the test, in SPEC order', () => {
  const spec = '# x\n## Interface\n- GET /v1/window/next returns the window\n- unrelated route /v1/other\n## Internals\n- GET /v1/window/next inside\n## Acceptance\n- 倒數畫面顯示下一個窗口\n- 付費頁的價格\n';
  assert.equal(specParts(spec, 'anything', 1000), spec.split('## Internals')[0].replace('# x\n', '') + spec.slice(spec.indexOf('## Acceptance')), 'small: Interface, Constraints, Acceptance whole');
  const got = specParts(spec, "request('/v1/window/next'); expect('倒數')", 40);
  assert.deepEqual(got.split('\n'), ['## Interface', '- GET /v1/window/next returns the window', '## Acceptance', '- 倒數畫面顯示下一個窗口']);
});

test('cto tests: Jev flags untraced files and repeating pairs above the threshold; a failed call is unchecked, never a flag', async () => {
  const root = repo({
    'docs/cto_jev/features/chart/SPEC.md': '# chart\n## Interface\n- GET /x\n## Internals\nsecret internals\n## Acceptance\n- shows x\n',
    'test/chart/windows.test.ts': "it('a')\nAPI_TOKEN=supersecretvalue\n",
    'test/chart/windows-hardening.test.ts': "it('b')\n",
    'test/chart/card.test.ts': "it('c')\n",
    'test/smoke.test.ts': "it('s')\n",
    'docs/cto_jev/features/today/SPEC.md': '# today\n## Internals\n- only internals\n',
    'test/today/view.test.ts': "it('t')\n",
  });
  const sent: any[] = [];
  globalThis.fetch = (async (_u: string, init: any) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    // An answer without the asked key (a thrown fetch would cool the provider down and leave every later call unchecked).
    if (body.state.includes('Test file test/chart/card.test.ts')) return new Response(JSON.stringify({ model: 'jev', answers: {}, usage: { input_tokens: 1, output_tokens: 1 } }));
    const untraced = body.state.includes('Test file test/chart/windows.test.ts') ? 0.9 : 0.2;
    return new Response(JSON.stringify({ model: 'jev', answers: body.questions.repeats ? { repeats: noul(0.8) } : { untraced: noul(untraced) }, usage: { input_tokens: 1, output_tokens: 1 } }));
  }) as any;
  const r = await screenTests(root, ctx());
  assert.equal(r.files, 3, 'the smoke test has no feature and today has no Interface, Constraints or Acceptance: neither is sent nor counted');
  assert.equal(r.pairs, 1);
  assert.deepEqual(r.flags.map((f) => `${f.kind}:${f.file}${f.other ? `<${f.other}` : ''}`).sort(), [
    'repeats:test/chart/windows-hardening.test.ts<test/chart/windows.test.ts', 'unchecked:test/chart/card.test.ts', 'untraced:test/chart/windows.test.ts',
  ]);
  const spec = sent.find((b) => b.questions.untraced && b.state.includes('windows.test.ts'));
  assert.ok(spec.state.includes('GET /x') && spec.state.includes('shows x') && !spec.state.includes('secret internals'), 'only Interface, Constraints and Acceptance go');
  assert.ok(!spec.state.includes('supersecretvalue') && spec.state.includes('[REDACTED'), 'test content is masked');
  const out = renderTests(r);
  assert.match(out[0], /3 feature test files, 1 related pairs; Jev flagged 2/);
  assert.match(out[1], /windows\.test\.ts  tests no SPEC line asks for \(0\.90\)/);
  assert.ok(out.some((l) => /card\.test\.ts  Jev unavailable; check by hand/.test(l)));
});

test('cto tests: a private key cut at the clip point is masked before the cut, so no part of it reaches Jev', async () => {
  const key = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCsecretkeybody\n-----END PRIVATE KEY-----\n';
  // clip cuts a 34,900-char file once, at 0.8 × 34,900 = 27,920 chars (6,980 tokens): 39 chars into a key that starts at
  // 27,881, so clipping first would send BEGIN and part of the body with no END line for the mask to match.
  const file = (c: string) => `${c.repeat(27_880)}\n${key}${c.repeat(34_900 - 27_881 - key.length)}`;
  const root = repo({
    'docs/cto_jev/features/chart/SPEC.md': '## Acceptance\n- x\n',
    'test/chart/a.test.ts': file('x'),
    'test/chart/a-more.test.ts': file('y'),
  });
  const sent: string[] = [];
  globalThis.fetch = (async (_u: string, init: any) => {
    const body = JSON.parse(init.body);
    sent.push(body.state);
    return new Response(JSON.stringify({ model: 'jev', answers: body.questions.repeats ? { repeats: noul(0.1) } : { untraced: noul(0.1) }, usage: { input_tokens: 1, output_tokens: 1 } }));
  }) as any;
  await screenTests(root, ctx());
  assert.equal(sent.length, 3, 'two files and one pair');
  for (const s of sent) assert.ok(!s.includes('BEGIN PRIVATE KEY') && !s.includes('secretkeybody'), 'no part of the key');
});

test('test and code recognizers: __tests__ at any depth, helpers, fixtures and built output are not code', () => {
  assert.ok(isTestFile('src/a.test.ts'));
  assert.ok(isTestFile('tests_py/test_x.py'));
  assert.ok(isTestFile('tests/UserTest.php'), 'PHP *Test.php');
  assert.ok(isTestFile('test/parser_test.exs'), 'Elixir *_test.exs');
  assert.ok(isTestFile('Tests/AppTests.swift'), 'Swift *Tests.swift');
  assert.ok(!isTestFile('src/UserController.php'), 'a PHP source file is not a test');
  assert.ok(isTestFile('src/__tests__/deep/util.ts'), '__tests__ at any depth, no .test. needed');
  assert.ok(!isTestFile('src/__tests__/data.json'), '__tests__ only counts code extensions');
  assert.ok(!isTestFile('e2e/helpers.ts'));
  assert.ok(isCodeFile('src/util.ts'));
  assert.ok(isCodeFile('crates/x/src/lib.rs'));
  for (const f of ['app/Models/User.php', 'Sources/App/main.swift', 'lib/app/worker.ex']) assert.ok(isCodeFile(f), f);
  for (const f of ['src/a.test.ts', 'src/__tests__/x.ts', 'dist/x.js', 'packages/web/build/a.js', 'vendor/y.go', 'e2e/helpers.ts', 'test/setup.ts', 'src/app.min.js', 'README.md', 'node_modules/x/index.js'])
    assert.ok(!isCodeFile(f), f);
});

test('cto tests: unplanned skips a vendored node_modules test file, as testFiles does', () => {
  const root = repo({
    '.cto.json': '{"test_plan": true}',
    'src/b.test.ts': '', 'node_modules/x/a.test.js': '',
  });
  assert.deepEqual(unplannedTests(root), ['src/b.test.ts']);
});

test('parsePlan: only dash-backtick lines under ## Tests count; folders, ./, backslashes; a glob stays literal', () => {
  const spec = [
    '# chart', '## Acceptance', '- `src/ignored.test.ts` · unit · x', '## Tests',
    '- `src/a.test.ts` · unit · AC1',
    'Assumed: `src/not-a-plan.test.ts`',
    '- `./src\\b.test.ts` · unit · rule',
    '- `test/chart/` · unit · folder',
    '- `e2e/*.spec.ts` · e2e · glob',
    '- no backticks here',
    '## Internals', '- `src/internal.test.ts`',
  ].join('\n');
  assert.deepEqual(parsePlan(spec), { paths: ['src/a.test.ts', 'src/b.test.ts', 'test/chart/', 'e2e/*.spec.ts'], hasSection: true });
  assert.deepEqual(parsePlan('## Tests\n\n## Internals\n'), { paths: [], hasSection: true }, 'a heading alone is a plan');
  assert.deepEqual(parsePlan('## Acceptance\n- `a.test.ts`\n'), { paths: [], hasSection: false });
});

test('isPlanned: exact and case-sensitive, folders at any depth, a glob matches no file', () => {
  const plans: Plan[] = [{ feature: 'chart', paths: ['src/a.test.ts', 'test/chart/', 'e2e/*.spec.ts'], hasSection: true }];
  assert.ok(isPlanned('src/a.test.ts', plans));
  assert.ok(!isPlanned('src/A.test.ts', plans));
  assert.ok(isPlanned('test/chart/x.test.ts', plans));
  assert.ok(isPlanned('test/chart/deep/y.test.ts', plans));
  assert.ok(!isPlanned('test/chartx/a.test.ts', plans), 'a folder is a folder, not a name prefix');
  assert.ok(!isPlanned('src/b.test.ts', plans));
  assert.ok(!isPlanned('e2e/login.spec.ts', plans));
});

test('cto tests: unplanned lists git-tracked test files no SPEC plans, printed first and without a Jev key', async () => {
  const root = repo({
    '.cto.json': '{"test_plan": true}',
    'docs/cto_jev/features/chart/SPEC.md': '## Tests\n- `./src/a.test.ts` · unit · AC\n- `test/chart/` · unit · AC\n',
    'src/a.test.ts': '', 'src/b.test.ts': '', 'test/chart/deep/y.test.ts': '', 'test_x.py': '', 'src/util.ts': '',
  });
  assert.deepEqual(readPlans(root).map((p) => [p.feature, p.paths, p.hasSection]), [['chart', ['src/a.test.ts', 'test/chart/'], true]]);
  assert.deepEqual(unplannedTests(root), ['src/b.test.ts', 'test_x.py']);

  const key = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  globalThis.fetch = (async () => { throw new Error('offline'); }) as any;
  try {
    const out = await runTests(root, 'en');
    assert.deepEqual(out.slice(0, 3), ["[cto] Unplanned test files (not in any SPEC's ## Tests): 2", '  src/b.test.ts', '  test_x.py']);
    assert.ok(out.some((l) => l.includes('Test screen')), 'the Jev screen still prints its line');
    const off = repo({ 'src/b.test.ts': '' });
    assert.ok(!(await runTests(off, 'en')).some((l) => l.includes('Unplanned')), 'test_plan off: no unplanned list');
  } finally {
    if (key !== undefined) process.env.OPENROUTER_API_KEY = key;
  }
});

const TASKS_PATH = 'docs/cto_jev/features/proof/TASKS.md';
const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
const git = (root: string, ...args: string[]) => execFileSync('git', [...GIT_ID, ...args], { cwd: root, encoding: 'utf8' }).trim();
function writeFiles(root: string, files: Record<string, string>) {
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), text); }
}
/** One commit of `files` on main, in a repo whose HEAD is main; `commit` adds more on the current branch. */
function gitRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'cto-rerun-'));
  cpSync(mainTemplate, root, { recursive: true });
  commit(root, files, 'base');
  return root;
}
function commit(root: string, files: Record<string, string>, msg: string) {
  writeFiles(root, files);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', msg);
}
/** A TASKS.md line per item; an acceptance line under it when `accept` is given. */
const item = (id: string, files: string, accept?: string, ticked = true) =>
  `- [${ticked ? 'x' : ' '}] ${id} check (files: ${files})\n${accept === undefined ? '' : `  驗收: ${accept}\n`}`;

test('rerunAcceptance: ticked tasks whose (files:) changed after the tag are listed, committed or not; manual, dropped and unticked are not', async () => {
  const root = gitRepo({
    [TASKS_PATH]: item('PROOF-1', 'scripts/x.mjs', 'node scripts/x.mjs') + item('PROOF-2', 'scripts/y.mjs', 'node scripts/y.mjs')
      + item('PROOF-3', 'scripts/z.mjs', 'node scripts/z.mjs') + item('PROOF-4', 'scripts/x.mjs', 'manual: look at x')
      + item('PROOF-5', 'scripts/x.mjs', 'node scripts/x.mjs', false)
      + `- [x] PROOF-6 check (dropped: not needed) (files: scripts/x.mjs)\n  驗收: node scripts/x.mjs\n`,
    'scripts/x.mjs': 'v1', 'scripts/y.mjs': 'v1', 'scripts/z.mjs': 'v1',
  });
  git(root, 'tag', 'v1.0.0');
  commit(root, { 'scripts/x.mjs': 'v2' }, 'change x');
  writeFiles(root, { 'scripts/z.mjs': 'v2' }); // uncommitted: the working tree counts
  const cfg = loadConfig(root);
  assert.deepEqual(rerunAcceptance(root, cfg), [
    { id: 'PROOF-1', accept: 'node scripts/x.mjs' },
    { id: 'PROOF-3', accept: 'node scripts/z.mjs' },
  ], 'PROOF-2 unchanged since the tag, PROOF-4 manual, PROOF-5 unticked, PROOF-6 dropped');
  globalThis.fetch = (async () => { throw new Error('offline'); }) as any;
  const out = await runTests(root, 'en');
  assert.match(out.join('\n'), /Acceptance to re-run[\s\S]*  PROOF-1  node scripts\/x\.mjs/, 'the section prints with the list');
});

test('rerunAcceptance: the test_command is in the full suite and is not listed; a plain command is', () => {
  const root = gitRepo({
    '.cto.json': '{"test_command": "npm test"}',
    [TASKS_PATH]: item('PROOF-1', 'scripts/x.mjs', 'npm test') + item('PROOF-2', 'scripts/x.mjs', 'node scripts/x.mjs'),
    'scripts/x.mjs': 'v1',
  });
  git(root, 'tag', 'v1.0.0');
  commit(root, { 'scripts/x.mjs': 'v2' }, 'change x');
  assert.deepEqual(rerunAcceptance(root, loadConfig(root)), [{ id: 'PROOF-2', accept: 'node scripts/x.mjs' }]);
});

test('rerunAcceptance: a command whose path tokens are all test files, or folders of test files, is in the full suite', () => {
  const root = gitRepo({
    [TASKS_PATH]: item('PROOF-1', 'src/a.ts', 'node --test dist/a.test.js') + item('PROOF-2', 'src/a.ts', 'node --test test/unit/')
      + item('PROOF-3', 'src/a.ts', 'node --test src/helper.ts') + item('PROOF-4', 'src/a.ts', 'npm run build && node --test dist/a.test.js'),
    'src/a.ts': 'v1', 'test/unit/one.test.js': '',
  });
  git(root, 'tag', 'v1.0.0');
  commit(root, { 'src/a.ts': 'v2' }, 'change a');
  assert.deepEqual(rerunAcceptance(root, loadConfig(root)).map((x) => x.id), ['PROOF-3'], 'a helper is no test file, so it is listed');
});

test('rerunAcceptance: with no test_command set, the one detected from package.json is the full suite', () => {
  const root = gitRepo({
    'package.json': '{"scripts": {"test": "node --test"}}',
    [TASKS_PATH]: item('PROOF-1', 'scripts/x.mjs', 'npm test') + item('PROOF-2', 'scripts/x.mjs', 'node scripts/x.mjs'),
    'scripts/x.mjs': 'v1',
  });
  git(root, 'tag', 'v1.0.0');
  commit(root, { 'scripts/x.mjs': 'v2' }, 'change x');
  assert.deepEqual(rerunAcceptance(root, loadConfig(root)), [{ id: 'PROOF-2', accept: 'node scripts/x.mjs' }]);
});

test('rerunAcceptance: a renamed (files:) path counts as changed, so its task is listed', () => {
  const root = gitRepo({
    [TASKS_PATH]: item('PROOF-1', 'scripts/old.mjs', 'node scripts/old.mjs'),
    'scripts/old.mjs': 'v1',
  });
  git(root, 'tag', 'v1.0.0');
  git(root, 'mv', 'scripts/old.mjs', 'scripts/new.mjs');
  git(root, 'commit', '-q', '-m', 'rename'); // rename detection would list only scripts/new.mjs
  assert.deepEqual(rerunAcceptance(root, loadConfig(root)), [{ id: 'PROOF-1', accept: 'node scripts/old.mjs' }]);
});

test('rerunAcceptance: `npm run build && npm test` is the full suite when one && part is the test_command', () => {
  const root = gitRepo({
    '.cto.json': '{"test_command": "npm test"}',
    [TASKS_PATH]: item('PROOF-1', 'src/a.ts', 'npm run build && npm test') + item('PROOF-2', 'src/a.ts', 'npm run build && node scripts/x.mjs'),
    'src/a.ts': 'v1', 'scripts/x.mjs': '',
  });
  git(root, 'tag', 'v1.0.0');
  commit(root, { 'src/a.ts': 'v2' }, 'change a');
  assert.deepEqual(rerunAcceptance(root, loadConfig(root)), [{ id: 'PROOF-2', accept: 'npm run build && node scripts/x.mjs' }]);
});

test('rerunAcceptance: a test_command with && matches itself, and a suite run with an extra non-build step is listed', () => {
  const root = gitRepo({
    '.cto.json': '{"test_command": "npm run build && npm test"}',
    [TASKS_PATH]: item('PROOF-1', 'src/a.ts', 'npm run build && npm test') + item('PROOF-2', 'src/a.ts', 'npm run build && npm test && node scripts/e2e.mjs'),
    'src/a.ts': 'v1', 'scripts/e2e.mjs': '',
  });
  git(root, 'tag', 'v1.0.0');
  commit(root, { 'src/a.ts': 'v2' }, 'change a');
  assert.deepEqual(rerunAcceptance(root, loadConfig(root)), [{ id: 'PROOF-2', accept: 'npm run build && npm test && node scripts/e2e.mjs' }]);
});

test('rerunAcceptance: in prototype e2e acceptance commands are left out, in build they are listed', () => {
  const tasks = item('P-1', 'src/a.ts', 'npx playwright test e2e/chat/') + item('P-2', 'src/a.ts', 'node scripts/smoke.mjs')
    + item('P-3', 'src/a.ts', 'node --test tests/e2e/flow.mjs') + item('P-4', 'src/a.ts', 'npx cypress run')
    + item('P-5', 'src/a.ts', 'node scripts/run.mjs --dir=e2e/chat') + item('P-6', 'src/a.ts', 'node tests\\e2e\\x.mjs')
    + item('P-7', 'src/a.ts', 'cd e2e && npm test') + item('P-8', 'src/a.ts', 'node scripts/e2e.mjs')
    + item('P-9', 'src/a.ts', 'npm run test:e2e');
  const root = gitRepo({ '.cto.json': '{"stage": "prototype"}', [TASKS_PATH]: tasks, 'src/a.ts': 'v1', 'scripts/smoke.mjs': '', 'scripts/e2e.mjs': '' });
  git(root, 'tag', 'v1.0.0');
  commit(root, { 'src/a.ts': 'v2' }, 'change a');
  assert.deepEqual(rerunAcceptance(root, loadConfig(root)).map((r) => r.id), ['P-2', 'P-8'], 'prototype: only the smoke commands; a file named e2e.mjs is not the e2e folder');
  commit(root, { '.cto.json': '{"stage": "build"}' }, 'switch to build');
  assert.deepEqual(rerunAcceptance(root, loadConfig(root)).map((r) => r.id), ['P-1', 'P-2', 'P-3', 'P-4', 'P-5', 'P-6', 'P-7', 'P-8', 'P-9'], 'build: every command');
});

test('openFindings: open P2/P3 review findings of the features changed since the release are listed; P1, ticked, dropped, manual, other tasks and untouched features are not; none in prototype', () => {
  const finding = (id: string, text: string, ticked = false, accept = 'npm test') => `- [${ticked ? 'x' : ' '}] ${id} ${text} (files: src/a.ts)\n  驗收: ${accept}\n`;
  const proof = item('P-1', 'src/a.ts', 'npm test')
    + finding('P-2', 'Review finding (wave P-1): fix x (P3)') + finding('P-3', 'Review finding (wave P-1): fix y (P2)')
    + finding('P-4', 'Review finding (wave P-1): crash (P1)') + finding('P-5', 'Review finding (wave P-1): done (P3)', true)
    + finding('P-6', 'Review finding (wave P-1): later (P3) (dropped: not needed)') + finding('P-7', 'Review finding (wave P-1): look (P3)', false, 'manual: colours @ /x')
    + finding('P-8', 'New screen (P2)') + finding('P-9', 'Remove the export button from the review screen (P2)') + finding('P-10', 'Add review finding export (P3)')
    + finding('P-11', 'Review screen for admins (P2)');
  const other = '- [ ] O-1 Review finding (wave O-0): old (P3) (files: src/b.ts)\n  驗收: npm test\n';
  const root = gitRepo({ [TASKS_PATH]: proof, 'docs/cto_jev/features/other/TASKS.md': other, 'src/a.ts': 'v1', 'src/b.ts': 'v1' });
  git(root, 'tag', 'v1.0.0');
  commit(root, { 'src/a.ts': 'v2' }, 'change a');
  assert.deepEqual(openFindings(root, loadConfig(root)).map((f) => f.id), ['P-2', 'P-3'], 'only the `Review finding (` marker counts: feature tasks that mention a review are not findings');
  commit(root, { '.cto.json': '{"stage": "prototype"}' }, 'prototype');
  assert.deepEqual(openFindings(root, loadConfig(root)), [], 'prototype: findings below P1 are not tasks');
});

test('openFindings: the exact marker `Review finding (` is the only one; `Review finding:` and `Review findings` are not listed', () => {
  const finding = (id: string, text: string) => `- [ ] ${id} ${text} (files: src/a.ts)\n  驗收: npm test\n`;
  const proof = item('P-1', 'src/a.ts', 'npm test')
    + finding('P-2', 'Review finding (wave P-1): fix x (P3)')
    + finding('P-3', 'Review finding: fix y (P3)')
    + finding('P-4', 'Review findings: fix z (P3)');
  const root = gitRepo({ [TASKS_PATH]: proof, 'src/a.ts': 'v1' });
  git(root, 'tag', 'v1.0.0');
  commit(root, { 'src/a.ts': 'v2' }, 'change a');
  assert.deepEqual(openFindings(root, loadConfig(root)).map((f) => f.id), ['P-2'], 'colon and plural forms are not findings; a looser matcher such as /^Review finding/ lists P-3 and P-4');
});

test('rerunAcceptance: with no tag the merge-base with main is the release, so a change made on main before the branch point is not listed', () => {
  const root = gitRepo({
    [TASKS_PATH]: item('PROOF-1', 'scripts/x.mjs', 'node scripts/x.mjs') + item('PROOF-2', 'scripts/y.mjs', 'node scripts/y.mjs'),
    'scripts/x.mjs': 'v1', 'scripts/y.mjs': 'v1',
  });
  commit(root, { 'scripts/x.mjs': 'v2' }, 'main: x'); // the merge-base is this commit
  git(root, 'checkout', '-q', '-b', 'feat');
  commit(root, { 'scripts/y.mjs': 'v2' }, 'feat: y');
  assert.deepEqual(rerunAcceptance(root, loadConfig(root)), [{ id: 'PROOF-2', accept: 'node scripts/y.mjs' }]);
});

test('runTests: open review findings of the changed features print as the cleanup to run before the merge', async () => {
  const root = gitRepo({
    [TASKS_PATH]: item('PROOF-1', 'src/a.ts', 'npm test') + '- [ ] PROOF-2 Review finding (wave PROOF-1): tidy x (P3) (files: src/a.ts)\n  驗收: npm test\n',
    'src/a.ts': 'v1',
  });
  git(root, 'tag', 'v1.0.0');
  commit(root, { 'src/a.ts': 'v2' }, 'change a');
  globalThis.fetch = (async () => { throw new Error('offline'); }) as any;
  const out = (await runTests(root, 'en')).join('\n');
  assert.match(out, /Open review findings[^\n]*one cleanup wave before the merge \(skip any you parked for the user\)\n  PROOF-2  Review finding \(wave PROOF-1\): tidy x/);
});

test('runTests: the acceptance section is not printed when nothing needs a re-run', async () => {
  const root = gitRepo({
    [TASKS_PATH]: item('PROOF-1', 'scripts/x.mjs', 'node scripts/x.mjs'),
    'scripts/x.mjs': 'v1',
  });
  git(root, 'tag', 'v1.0.0');
  globalThis.fetch = (async () => { throw new Error('offline'); }) as any;
  const out = await runTests(root, 'en');
  assert.ok(!out.join('\n').includes('Acceptance to re-run'), 'no changed (files:) since the tag: no section');
  assert.ok(!out.join('\n').includes('Open review findings'), 'no open finding: no cleanup section');
  assert.ok(out.some((l) => l.includes('Test screen')), 'the rest of the output is unchanged');
});

// A commit dated at noon of `day`, so the tag's date (%cs) does not depend on when the test runs.
const commitOn = (root: string, day: string, files: Record<string, string>, msg: string) => {
  writeFiles(root, files);
  git(root, 'add', '-A');
  execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', msg], { cwd: root, env: { ...process.env, GIT_COMMITTER_DATE: `${day}T12:00:00`, GIT_AUTHOR_DATE: `${day}T12:00:00` } });
};
/** Tag v1.0.0 on 2026-12-08, a non-version tag after it (the lookup must skip it), and `reviews` as the chart feature's REVIEW.md. */
function flowRepo(reviews: string): string {
  const root = mkdtempSync(join(tmpdir(), 'cto-flow-'));
  cpSync(mainTemplate, root, { recursive: true });
  commitOn(root, '2026-12-08', { 'src/a.ts': 'v1' }, 'release');
  git(root, 'tag', 'v1.0.0');
  commitOn(root, '2026-12-20', { 'src/a.ts': 'v2' }, 'later');
  git(root, 'tag', 'deploy-2026-12-20');
  writeFiles(root, { 'docs/cto_jev/features/chart/REVIEW.md': reviews });
  return root;
}

test('runTests: the Flow section compares this release with the one before; a rise of 1.5x or more is marked worse', async () => {
  const root = flowRepo([
    '## 2026-11-01 wave A', '- Round 1: P1 0, P2 1, P3 0', '',
    '## 2026-11-02 wave B', '- Round 1: P1 0, P2 1, P3 0', '',
    '## 2026-11-03 wave C', '- Round 1: P1 0, P2 1, P3 0', '',
    '## 2026-12-09 wave D', '- Round 1: P1 1, P2 1, P3 0', '',
    '## 2026-12-10 wave E', '- Round 1: P1 1, P2 0, P3 0', '',
  ].join('\n'));
  globalThis.fetch = (async () => { throw new Error('offline'); }) as any;
  const out = await runTests(root, 'en');
  const at = out.indexOf('Flow since v1.0.0 (before: up to v1.0.0)');
  assert.ok(at >= 0, 'title names the last v* tag (the deploy- tag after it is skipped) and has no previous tag');
  assert.equal(out[at + 1], '  rounds/review  1.0  (before 1.0)');
  assert.equal(out[at + 2], '  P1/review  1.0  (before 0.0)  <- worse', 'P1 rose from 0.0 to 1.0: worse');
  assert.equal(out[at + 3], '  P2+P3/review  0.5  (before 1.0)', 'compared on raw values: 0.5 against 1.0 is not worse');
  assert.equal(out[at + 4], '  left/review  0.0  (before 0.0)');
  assert.equal(out[at + 5], '  long turns/review  0.0  (before n/a)', 'no turn warnings recorded: the previous period is not covered');
  assert.equal(out.length, at + 6, 'the Flow section is the last part of the output');
});

test('runTests: with fewer than 3 reviews before, the Flow title says too few and the rows carry no comparison', async () => {
  const root = flowRepo([
    '## 2026-11-01 wave A', '- Round 1: P1 0, P2 1, P3 0', '',
    '## 2026-11-02 wave B', '- Round 1: P1 0, P2 1, P3 0', '',
    '## 2026-12-09 wave D', '- Round 1: P1 1, P2 1, P3 0', '',
  ].join('\n'));
  globalThis.fetch = (async () => { throw new Error('offline'); }) as any;
  const out = await runTests(root, 'en');
  const at = out.findIndex((l) => l.startsWith('Flow since v1.0.0 (before: up to v1.0.0)'));
  assert.ok(at >= 0 && out[at].endsWith(': too few reviews before to compare'), out[at]);
  for (const row of out.slice(at + 1, at + 6)) {
    assert.ok(!row.includes('(before') && !row.includes('<- worse'), `no comparison on: ${row}`);
  }
  assert.equal(out[at + 2], '  P1/review  1.0');
});

test('runTests: no Flow section without docs/cto_jev/', async () => {
  const root = gitRepo({ 'src/a.ts': 'v1' });
  git(root, 'tag', 'v1.0.0');
  globalThis.fetch = (async () => { throw new Error('offline'); }) as any;
  assert.ok(!(await runTests(root, 'en')).some((l) => l.startsWith('Flow')), 'the flow is not used here');
});

test('rerunAcceptance: the release base is the v* tag, so a later non-version tag (deploy-x) is not taken for it', () => {
  const root = gitRepo({ [TASKS_PATH]: item('PROOF-1', 'scripts/x.mjs', 'node scripts/x.mjs'), 'scripts/x.mjs': 'v1' });
  git(root, 'tag', 'v1.0.0');
  commit(root, { 'scripts/x.mjs': 'v2' }, 'change x');
  git(root, 'tag', 'deploy-x');
  assert.deepEqual(rerunAcceptance(root, loadConfig(root)), [{ id: 'PROOF-1', accept: 'node scripts/x.mjs' }],
    'the change after v1.0.0 is listed; with deploy-x as the base nothing would be');
});

test('runTests: the zh-TW Flow title names the before part in Chinese', async () => {
  const root = flowRepo([
    '## 2026-11-01 wave A', '- Round 1: P1 0, P2 1, P3 0', '',
    '## 2026-11-02 wave B', '- Round 1: P1 0, P2 1, P3 0', '',
    '## 2026-11-03 wave C', '- Round 1: P1 0, P2 1, P3 0', '',
    '## 2026-12-09 wave D', '- Round 1: P1 1, P2 1, P3 0', '',
  ].join('\n'));
  globalThis.fetch = (async () => { throw new Error('offline'); }) as any;
  const out = await runTests(root, 'zh-TW');
  const at = out.indexOf('Flow 自 v1.0.0 起 (前一段：v1.0.0 之前)');
  assert.ok(at >= 0, out.join('\n'));
  const rows = out.slice(at + 1, at + 6);
  assert.equal(rows.length, 5, out.join('\n'));
  for (const row of rows) assert.ok(row.includes('(前一段 ') && !row.includes('before'), `zh row without zh before: ${row}`);
  assert.equal(rows[1], '  P1/review  1.0  (前一段 0.0)  <- 變差', 'P1 rose from 0.0 to 1.0: worse, in zh');
});

test('runTests: the zh-TW 14-day Flow title names the before part in Chinese', async () => {
  const root = gitRepo({ 'src/a.ts': 'v1', 'docs/cto_jev/.keep': '' });
  globalThis.fetch = (async () => { throw new Error('offline'); }) as any;
  const out = await runTests(root, 'zh-TW');
  assert.ok(out.some((l) => l.startsWith('Flow，最近 14 天 (前一段：前 14 天)')), out.join('\n'));
});
