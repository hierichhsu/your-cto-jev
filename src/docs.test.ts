import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadBrain } from './brain.js';
import { alignmentIssues, docCandidates, docsReport, judgeDocs, renderAlignment, renderDocs, type AlignIssue, type AlignRule, type DocCandidate } from './docs.js';

process.env.APPDATA = mkdtempSync(join(tmpdir(), 'cto-home-')); // never read the user's real keys and prefs
// never read the developer's git config (a global core.hooksPath or commit.gpgsign breaks the temp repos)
process.env.GIT_CONFIG_GLOBAL = join(mkdtempSync(join(tmpdir(), 'cto-gitconfig-')), 'gitconfig');
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.OPENROUTER_API_KEY = 'k';
const ctx = () => ({ brain: loadBrain(mkdtempSync(join(tmpdir(), 'cto-brain-'))), lang: 'en' as const, timeoutMs: 1000, notices: new Set<string>() });
const noul = (v: number) => ({ type: 'noul', noul: v });
const ask = (file: string, open = 0): DocCandidate => ({ file, verdict: 'ask', reason: 'r', open, done: 1, lastModifiedDays: 1 });

test('cto docs: rules classify stale planning markdown and leave the rest alone', () => {
  const repo = mkdtempSync(join(tmpdir(), 'cto-docs-'));
  const g = (args: string[], env: Record<string, string> = {}) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, ...env } });
  const put = (file: string, text: string) => { mkdirSync(dirname(join(repo, file)), { recursive: true }); writeFileSync(join(repo, file), text); };
  g(['init', '-q']);
  g(['config', 'user.email', 't@example.com']);
  g(['config', 'user.name', 't']);
  g(['config', 'core.autocrlf', 'false']); // keep Windows CRLF warnings out of the test output

  // Fully ticked and committed long ago: the 30-day rule.
  put('old.md', '# Done\n- [x] shipped\n- [x] tested\n');
  g(['add', '.']);
  const old = '2020-01-01T00:00:00Z';
  g(['commit', '-q', '-m', 'old'], { GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old });

  put('README.md', '- [ ] excluded by name\n');
  put('docs/guide.md', '# Guide\nNo boxes here.\n');
  put('docs/howto.md', 'Example plan:\n```md\n- [ ] not a real item\n- [x] nor this\n```\n');
  put('TODO.md', '- [x] a\n- [X] b\n');
  put('.planning/x.md', '- [x] done\n- [ ] still open\n- [ ] and this\n');
  put('notes/ideas.md', '- [ ] think about it\n```\n- [x] fenced, must not count as done\n```\n');
  g(['add', '.']);
  g(['commit', '-q', '-m', 'now']);

  const got = docCandidates(repo);
  const by = Object.fromEntries(got.map((c) => [c.file, c]));
  assert.deepEqual(Object.keys(by).sort(), ['.planning/x.md', 'TODO.md', 'notes/ideas.md', 'old.md']);

  assert.equal(by['TODO.md'].verdict, 'delete');
  assert.match(by['TODO.md'].reason, /every item ticked/);
  assert.deepEqual([by['TODO.md'].open, by['TODO.md'].done], [0, 2]);

  assert.equal(by['old.md'].verdict, 'delete');
  assert.match(by['old.md'].reason, /untouched for \d+ days/);
  assert.ok((by['old.md'].lastModifiedDays ?? 0) > 2000, 'commit date came from GIT_COMMITTER_DATE');

  assert.equal(by['.planning/x.md'].verdict, 'merge');
  assert.match(by['.planning/x.md'].reason, /2 open items/);

  assert.equal(by['notes/ideas.md'].verdict, 'ask');
  assert.deepEqual([by['notes/ideas.md'].open, by['notes/ideas.md'].done], [1, 0], 'fenced box does not count');
  assert.ok(by['notes/ideas.md'].lastModifiedDays !== null && by['notes/ideas.md'].lastModifiedDays <= 1);

  const out = renderDocs(got);
  const idx = (s: string) => out.findIndex((l) => l.startsWith(s));
  assert.ok(idx('Delete') < idx('Merge into a feature') && idx('Merge into a feature') < idx('Needs a look'));
  assert.ok(idx('  TODO.md  0 open · 2 done · ') > idx('Delete') && idx('  TODO.md  0 open · 2 done · ') < idx('Merge into a feature'));
  assert.ok(idx('  .planning/x.md  2 open · 1 done · ') > idx('Merge into a feature'));
  assert.ok(idx('  notes/ideas.md  1 open · 0 done · 0d old  — ') > idx('Needs a look'));
  assert.match(out.at(-1)!, /only suggests/);

  assert.deepEqual(renderDocs([]), ['No stale planning documents outside docs/cto_jev/.']);
  const zh = renderDocs(got, 'zh-TW');
  assert.ok(zh.includes('刪除') && zh.includes('要看一下') && /只給建議/.test(zh.at(-1)!), 'zh-TW titles and footer');
});

test('cto docs: Jev turns ask candidates into delete / merge / archive, leaves user docs alone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cto-docs-jev-'));
  const put = (file: string, text: string) => writeFileSync(join(root, file), text);
  put('done.md', '- [x] shipped\nAPI_TOKEN=supersecretvalue\n');
  put('todo.md', '- [ ] next\n');
  put('half.md', '- [x] a\n- [ ] b\n');
  put('old-spec.md', 'Old design\n');
  put('guide.md', '# How to use\n');
  const answers: Record<string, [number, number, number]> = {
    'done.md': [0.9, 0.8, 0.1], 'todo.md': [0.9, 0.2, 0.1], 'half.md': [0.9, 0.8, 0.1], 'old-spec.md': [0.9, 0.2, 0.9], 'guide.md': [0.2, 0.5, 0.5],
  };
  const sent: Record<string, any> = {};
  globalThis.fetch = (async (_u: string, init: any) => {
    const body = JSON.parse(init.body);
    const file = Object.keys(answers).find((f) => body.state.includes(`Document ${f}:`))!;
    sent[file] = body;
    const [planning, finished, conflicts] = answers[file];
    return new Response(JSON.stringify({ model: 'jev', answers: { planning: noul(planning), finished: noul(finished), conflicts: noul(conflicts) }, usage: { input_tokens: 1, output_tokens: 1 } }));
  }) as any;

  const rule: DocCandidate = { file: 'TODO.md', verdict: 'delete', reason: 'rule', open: 0, done: 2, lastModifiedDays: 1 };
  const got = await judgeDocs(root, [rule, ask('done.md'), ask('todo.md', 1), ask('half.md', 1), ask('old-spec.md'), ask('guide.md')], ctx());
  const by = Object.fromEntries(got.map((c) => [c.file, c]));
  assert.deepEqual(by['TODO.md'], rule, 'rule verdicts pass through untouched');
  assert.equal(by['done.md'].verdict, 'delete');
  assert.match(by['done.md'].reason, /planning 0\.90 · finished 0\.80 · conflicts 0\.10/);
  assert.equal(by['todo.md'].verdict, 'merge');
  assert.equal(by['half.md'].verdict, 'archive');
  assert.equal(by['old-spec.md'].verdict, 'archive');
  assert.match(by['old-spec.md'].reason, /contradicts current features/);
  assert.equal(by['guide.md'].verdict, 'ask');
  assert.match(by['guide.md'].reason, /looks like user documentation; not touched/);

  assert.equal(Object.keys(sent).length, 5, 'one request per ask candidate, none for rule verdicts');
  assert.deepEqual(Object.keys(sent['done.md'].questions), ['planning', 'finished', 'conflicts']);
  assert.ok(sent['done.md'].state.includes('# INDEX'), 'INDEX is part of the state');
  assert.ok(!sent['done.md'].state.includes('supersecretvalue') && sent['done.md'].state.includes('[REDACTED'), 'file content is masked');

  const out = renderDocs(got);
  const idx = (s: string) => out.findIndex((l) => l.startsWith(s));
  assert.ok(idx('Merge into a feature') < idx('Archive to docs/cto_jev/archive/') && idx('Archive to docs/cto_jev/archive/') < idx('Needs a look'));
  assert.ok(idx('  half.md  ') > idx('Archive to docs/cto_jev/archive/') && idx('  half.md  ') < idx('Needs a look'));
  assert.match(out.at(-1)!, /only suggests/);
});

test('cto docs: Jev failure or a malformed answer fails open; nothing to ask means no network call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cto-docs-jev-'));
  writeFileSync(join(root, 'a.md'), '- [ ] x\n');
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error('offline'); }) as any;
  let got = await judgeDocs(root, [ask('a.md', 1)], ctx());
  assert.equal(got[0].verdict, 'ask');
  assert.equal(got[0].reason, 'Jev unavailable; decide by hand');
  assert.equal(calls, 1);

  globalThis.fetch = (async () => new Response(JSON.stringify({ answers: { planning: noul(0.9), finished: { type: 'choice', choice: 'yes' } } }))) as any;
  got = await judgeDocs(root, [ask('a.md', 1)], ctx());
  assert.deepEqual([got[0].verdict, got[0].reason], ['ask', 'Jev unavailable; decide by hand']);

  delete process.env.OPENROUTER_API_KEY;
  got = await judgeDocs(root, [ask('a.md', 1)], ctx());
  assert.deepEqual([got[0].verdict, got[0].reason], ['ask', 'Jev unavailable; decide by hand'], 'no key');
  process.env.OPENROUTER_API_KEY = 'k';

  calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error('must not be called'); }) as any;
  const rules: DocCandidate[] = [{ file: 'TODO.md', verdict: 'delete', reason: 'rule', open: 0, done: 2, lastModifiedDays: 1 }];
  assert.deepEqual(await judgeDocs(root, rules, ctx()), rules);
  assert.equal(calls, 0);
});

// one `git init` with its config for the file; each alignRepo copies it (a git spawn costs ~85 ms on Windows, a copy ~20 ms)
const alignTemplate = (() => {
  const d = mkdtempSync(join(tmpdir(), 'cto-align-tpl-'));
  const g = (...args: string[]) => execFileSync('git', args, { cwd: d, encoding: 'utf8', env: { ...process.env } });
  g('init', '-q');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 't');
  g('config', 'core.autocrlf', 'false');
  return d;
})();

// Temp repo with the files committed; `cfg` is .cto.json (undefined: none, so the verify command is detected or unknown).
function alignRepo(files: Record<string, string>, cfg?: string) {
  const repo = mkdtempSync(join(tmpdir(), 'cto-align-'));
  cpSync(alignTemplate, repo, { recursive: true });
  const g = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env } });
  const put = (file: string, text: string) => { mkdirSync(dirname(join(repo, file)), { recursive: true }); writeFileSync(join(repo, file), text); };
  for (const [file, text] of Object.entries(files)) put(file, text);
  if (cfg !== undefined) put('.cto.json', cfg);
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  return { repo, g };
}
const TASKS = 'docs/cto_jev/features/a/TASKS.md';
/** Task ids of the issues for one rule, read from their TASKS.md lines. */
const idsOf = (issues: AlignIssue[], rule: AlignRule, text: string) =>
  issues.filter((i) => i.rule === rule).map((i) => /\] ([A-Z][A-Z0-9]*-\d+(?:\.\d+)*)/.exec(text.split('\n')[i.line - 1])![1]);

test('cto docs alignment: a ticked task whose path never existed is listed; deleted-after-commit, dropped, globs, quoted tags are not', async () => {
  const text = [
    '- [x] DOC-1 deleted after a commit (files: gone.ts)',
    '- [x] DOC-2 never existed (files: never.ts)',
    '- [x] DOC-3 dropped (files: never3.ts) (dropped: no longer needed)',
    '- [x] DOC-4 glob (files: e2e/*.ts)',
    '- [x] DOC-5 missing directory (files: src/nope/)',
    '- [x] DOC-6 existing file (files: README.md)',
    '- [ ] DOC-7 not ticked (files: never7.ts)',
    '- [x] DOC-8 quotes `(files: e2e/)` only',
  ].join('\n') + '\n';
  const { repo, g } = alignRepo({ [TASKS]: text, 'gone.ts': 'x\n', 'README.md': '# r\n' });
  g('rm', '-q', 'gone.ts');
  g('commit', '-q', '-m', 'remove');

  const issues = alignmentIssues(repo);
  assert.deepEqual(idsOf(issues, 'never_existed', text), ['DOC-2', 'DOC-5']);
  assert.ok(issues.every((i) => i.file === TASKS));

  const report = await docsReport(repo, ctx());
  assert.equal(report[0], 'No stale planning documents outside docs/cto_jev/.', 'no stale docs: alignment still prints');
  assert.ok(report.includes('Alignment checks for docs/cto_jev/ (rules only)'));
  assert.ok(report.some((l) => l.startsWith(`  ${TASKS}:2  path never existed  — `)));
  assert.match(report.at(-1)!, /only suggests/);
  const zh = renderAlignment(issues, 'zh-TW');
  assert.equal(zh[0], 'docs/cto_jev/ 對齊檢查（只用規則）');
  assert.match(zh[1], /^ {2}docs\/cto_jev\/features\/a\/TASKS\.md:2 {2}路徑從沒存在過  — 改成真正改到的路徑$/);
});

test('cto docs alignment: an unticked doc-only task whose acceptance is exactly the verify command is listed; narrowed or code-touching ones are not', () => {
  const text = [
    '- [ ] DOC-10 doc only, exact command (files: docs/a.md)',
    '  驗收: npm test',
    '- [ ] DOC-11 narrowed (files: docs/b.md)',
    '  驗收: npm test -- -t x',
    '- [x] DOC-12 ticked (files: docs/c.md)',
    '  驗收: npm test',
    '- [ ] DOC-13 touches code (files: src/x.ts)',
    '  驗收: npm test',
    '- [ ] DOC-14 quotes `(files: e2e/)` only',
    '  驗收: npm test',
  ].join('\n') + '\n';
  const files = { [TASKS]: text, 'docs/a.md': '', 'docs/b.md': '', 'docs/c.md': '', 'src/x.ts': '' };
  const { repo } = alignRepo(files, '{"test_command": "npm test"}');
  assert.deepEqual(idsOf(alignmentIssues(repo), 'acceptance', text), ['DOC-10']);

  const { repo: unknown } = alignRepo(files); // no .cto.json, no package.json: the verify command is unknown, the rule is skipped
  assert.deepEqual(idsOf(alignmentIssues(unknown), 'acceptance', text), []);
});

test('cto docs alignment: a parent with every child ticked but unticked itself; a parent with its own files or acceptance', () => {
  const text = [
    '- [ ] DOC-20 all children ticked',
    '  - [x] DOC-20.1 one',
    '  - [x] DOC-20.2 two (dropped: not needed)',
    '- [ ] DOC-21 one child open',
    '  - [x] DOC-21.1 one',
    '  - [ ] DOC-21.2 two',
    '- [ ] DOC-22 own files (files: src/p.ts)',
    '  - [ ] DOC-22.1 child',
    '- [ ] DOC-23 own acceptance',
    '  驗收: npm test',
    '  - [ ] DOC-23.1 child',
  ].join('\n') + '\n';
  const { repo } = alignRepo({ [TASKS]: text, 'src/p.ts': '' }, '{"test_command": "npm test"}');
  const issues = alignmentIssues(repo);
  assert.deepEqual(idsOf(issues, 'parent_unticked', text), ['DOC-20']);
  assert.deepEqual(idsOf(issues, 'parent_acceptance', text), ['DOC-22', 'DOC-23']);
  assert.deepEqual(idsOf(issues, 'acceptance', text), [], 'parents with children are not doc-only leaves');
});

test('cto docs alignment: SPEC headings out of Interface, Constraints, Acceptance, Internals order are listed; missing ones are fine', () => {
  const { repo } = alignRepo({
    'docs/cto_jev/features/spec-ok/SPEC.md': '# S\n\n## Interface\nx\n\n## Acceptance\ny\n\n## Internals\nz\n',
    'docs/cto_jev/features/spec-bad/SPEC.md': '# S\n## Acceptance\n## Constraints\n## Internals\n',
  });
  assert.deepEqual(alignmentIssues(repo), [{ file: 'docs/cto_jev/features/spec-bad/SPEC.md', line: 3, rule: 'spec_order' }]);
});

test('cto docs alignment: SPEC Tests before Acceptance is listed; Tests between Acceptance and Internals is not; a missing Tests is fine', () => {
  const { repo } = alignRepo({
    'docs/cto_jev/features/tests-early/SPEC.md': '# S\n## Interface\n## Tests\n## Acceptance\n## Internals\n',
    'docs/cto_jev/features/tests-mid/SPEC.md': '# S\n## Interface\n## Acceptance\n## Tests\n## Internals\n',
    'docs/cto_jev/features/tests-none/SPEC.md': '# S\n## Interface\n## Acceptance\n## Internals\n',
  });
  assert.deepEqual(alignmentIssues(repo), [{ file: 'docs/cto_jev/features/tests-early/SPEC.md', line: 4, rule: 'spec_order' }]);
});

test('cto docs alignment: a clean docs/cto_jev/ prints no section', async () => {
  const { repo } = alignRepo({ [TASKS]: '- [x] DOC-40 done (files: README.md)\n- [ ] DOC-41 open (files: src/x.ts)\n', 'README.md': '# r\n', 'src/x.ts': '' });
  assert.deepEqual(alignmentIssues(repo), []);
  assert.deepEqual(renderAlignment([]), []);
  assert.deepEqual(await docsReport(repo, ctx()), ['No stale planning documents outside docs/cto_jev/.']);
  assert.deepEqual(renderDocs([], 'en', []), ['No stale planning documents outside docs/cto_jev/.']);
});

test('cto docs alignment: a (files: -) placeholder is no path; a dropped marker only quoted in backticks is not dropped; full-width parens are', () => {
  const text = [
    '- [x] DOC-50 placeholder (files: -)',
    '- [x] DOC-51 quoted `(dropped: no)` (files: never51.ts)',
    '- [x] DOC-52 full-width （dropped：not needed） (files: never52.ts)',
  ].join('\n') + '\n';
  const { repo } = alignRepo({ [TASKS]: text });
  assert.deepEqual(idsOf(alignmentIssues(repo), 'never_existed', text), ['DOC-51']);
});

test('cto docs alignment: no git history (a shallow clone, or not a repo at all) skips the never-existed rule instead of listing every missing path', () => {
  const text = '- [x] DOC-60 gone (files: never60.ts)\n';
  const { repo } = alignRepo({ [TASKS]: text });
  // git knows only this commit, so a path missing from it proves nothing
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  writeFileSync(join(repo, '.git', 'shallow'), sha + '\n');
  assert.deepEqual(idsOf(alignmentIssues(repo), 'never_existed', text), []);

  const plain = mkdtempSync(join(tmpdir(), 'cto-plain-'));
  mkdirSync(dirname(join(plain, TASKS)), { recursive: true });
  writeFileSync(join(plain, TASKS), text);
  assert.deepEqual(idsOf(alignmentIssues(plain), 'never_existed', text), []);
});

test('cto docs alignment: SPEC headings inside ``` or ~~~ fences are not sections', () => {
  const { repo } = alignRepo({
    'docs/cto_jev/features/spec-fence/SPEC.md': '# S\n## Acceptance\n```md\n## Interface\n```\n~~~\n## Constraints\n~~~\n## Internals\n',
  });
  assert.deepEqual(alignmentIssues(repo), []);
});
