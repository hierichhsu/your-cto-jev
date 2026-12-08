import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FLOW_DIR, duplicateIds, featureIndex, indexStale, isFinding, openTasks, parseTasks, renderIndex, runsAlone, writeIndex, type Task } from './flow.js';

test('isFinding: the text starts with the Review finding ( marker after the tags; a marker quoted later or without the paren is not', () => {
  const tasks = parseTasks('- [ ] A-1 (P2) Review finding (wave A-0): tidy (files: src/a/)\n- [ ] A-2 Fix the `Review finding (` marker (files: src/b/)\n- [ ] A-3 Review finding without the wave (files: src/c/)\n', 'a', 'TASKS.md');
  assert.deepEqual(tasks.map(isFinding), [true, false, false]);
});

test('openTasks: after: on a parent waits for its children, not its own box; full-width 驗收： is read; duplicate ids found', () => {
  const tasks = parseTasks([
    '- [ ] A-1 parent',
    '  - [x] A-1.1 one',
    '  - [ ] A-1.2 two',
    '    驗收：npm test -- two',
    '- [ ] A-2 next (after: A-1)',
    '- [ ] A-2 again',
  ].join('\n'), 'a', 'TASKS.md');
  assert.equal(tasks.find((t) => t.id === 'A-1.2')?.accept, 'npm test -- two');
  assert.deepEqual(openTasks(tasks).blocked.map((b) => `${b.task.id}:${b.waitingOn}`), ['A-2:A-1']);
  tasks.find((t) => t.id === 'A-1.2')!.done = true;
  assert.ok(openTasks(tasks).ready.some((t) => t.text === 'next'), 'all children done: the parent counts as done although its box is empty');
  assert.deepEqual(duplicateIds(tasks), ['A-2']);
});

test('parseTasks: tags quoted in inline code are text, not (files:)/(after:)/(P1)/(seq)', () => {
  const [t] = parseTasks('- [ ] A-1 quotes `(files: e2e/)` and `(after: A-0)` and `(P1)` (files: src/a.ts)', 'a', 'TASKS.md');
  assert.deepEqual(t.files, ['src/a.ts'], 'only the real tag is read');
  assert.deepEqual(t.after, []);
  assert.equal(t.priority, undefined);
  assert.equal(t.text, 'quotes `(files: e2e/)` and `(after: A-0)` and `(P1)`', 'the quotes stay in the text');
  const [u] = parseTasks('- [ ] A-2 only `(seq)` quoted', 'a', 'TASKS.md');
  assert.equal(u.seq, undefined);
  assert.equal(u.text, 'only `(seq)` quoted');
});

test('parseTasks: a (files:) value keeps one level of parens in a path, and backticked paths are read without the backticks', () => {
  const [t] = parseTasks('- [ ] A-3 chart (files: apps/mobile/app/(tabs)/chart.tsx, src/b.ts)', 'a', 'TASKS.md');
  assert.deepEqual(t.files, ['apps/mobile/app/(tabs)/chart.tsx', 'src/b.ts']);
  assert.equal(t.text, 'chart');
  const [u] = parseTasks('- [ ] A-4 backticked (files: `src/a.ts`, `src/b.ts`) (after: `A-3`)', 'a', 'TASKS.md');
  assert.deepEqual(u.files, ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(u.after, ['A-3']);
  assert.equal(u.text, 'backticked');
  const [w] = parseTasks('- [ ] A-5 quotes `(files: e2e/)` (files: `src/c.ts`)', 'a', 'TASKS.md');
  assert.deepEqual(w.files, ['src/c.ts'], 'a quoted tag stays text next to a real one');
});

test('parseTasks: (files: -) is a placeholder, so no caller reads it as a path; a lone backtick in a tag value is a character', () => {
  const [t] = parseTasks('- [ ] A-6 nothing to touch (files: -)', 'a', 'TASKS.md');
  assert.deepEqual(t.files, [], 'the placeholder is dropped where the file is parsed');
  assert.equal(runsAlone(t), true, 'with no files the task runs alone, as brief and the overlap check need');
  const [u] = parseTasks('- [ ] A-7 odd (files: a`b.ts, src/c.ts)', 'a', 'TASKS.md');
  assert.deepEqual(u.files, ['a`b.ts', 'src/c.ts'], 'the lone backtick is kept, and the tag is read');
  assert.equal(u.text, 'odd', 'the tag does not stay in the text');
});

test('parseTasks: an unclosed tag before many code spans parses at once (no exponential backtracking)', () => {
  const start = Date.now();
  parseTasks(`- [ ] A-8 broken (files: src/a.ts, ${'`x` '.repeat(30)}`, 'a', 'TASKS.md');
  assert.ok(Date.now() - start < 500, `took ${Date.now() - start} ms`);
});

test('parseTasks: a stray backtick pairs with nothing in the next tag, and one span around the whole list leaves no backtick in a path', () => {
  const [t] = parseTasks('- [ ] A-10 odd (files: a`b.ts, `src/c.ts`) (after: `A-9`)', 'a', 'TASKS.md');
  assert.deepEqual(t.files, ['a`b.ts', 'src/c.ts']);
  assert.deepEqual(t.after, ['A-9']);
  const [w] = parseTasks('- [ ] A-14 wrapped (files: `src/a.ts, src/b.ts`) see `foo`', 'a', 'TASKS.md');
  assert.deepEqual(w.files, ['src/a.ts', 'src/b.ts']);
  assert.equal(w.text, 'wrapped see `foo`');
});

test('parseTasks: a line of 20k spaces parses fast with or without a tag after it (the space run is tried once)', () => {
  const pad = ' '.repeat(20000);
  const cases: [string, (t: Task) => boolean][] = [
    [`- [ ] A-11 a${pad}b`, (t) => t.text === `a${pad}b`],
    [`- [ ] A-12 a${pad}(P1) (files: src/d.ts)`, (t) => t.priority === 'P1' && t.files.join() === 'src/d.ts' && t.text === 'a'],
    [`- [ ] A-13 a${pad}(seq) b`, (t) => t.seq === true && t.text === 'a b'],
  ];
  for (const [line, ok] of cases) {
    const start = Date.now();
    const [t] = parseTasks(line, 'a', 'TASKS.md');
    const ms = Date.now() - start;
    assert.ok(ok(t), `parsed wrongly: ${JSON.stringify(t)}`);
    assert.ok(ms < 200, `took ${ms} ms`);
  }
});

test('parseTasks reads the acceptance line as the stop check does: indented under its own item, first one only', () => {
  const accept = (...lines: string[]) => Object.fromEntries(parseTasks(lines.join('\n'), 'a', 'TASKS.md').map((t) => [t.id, t.accept ?? '-']));
  assert.deepEqual(accept('- [ ] A-1 one', '  驗收: `manual: badge @ /list`'), { 'A-1': 'manual: badge @ /list' }, 'backticks off');
  assert.deepEqual(accept('- [ ] A-1 one', '驗收: npm test'), { 'A-1': '-' }, 'not indented: not its line');
  assert.deepEqual(accept('- [ ] A-1 one', '  - [ ] no id', '    驗收: npm test'), { 'A-1': '-' }, 'under an item without an id');
  assert.deepEqual(accept('- [ ] A-1 one', '  accept: ``', '  accept: npm test'), { 'A-1': '-' }, 'an empty first line is the line');
  assert.deepEqual(accept('- [ ] A-1 one', '  note', '  驗收: npm test'), { 'A-1': 'npm test' }, 'prose before it is skipped');
  assert.deepEqual(accept('- [ ] A-1 one', '```', 'x', '```', '  驗收: npm test'), { 'A-1': '-' }, 'a fence at the item\'s depth ends it');
});

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'cto-index-'));
  const feature = (slug: string, files: Record<string, string>) => {
    const dir = join(root, FLOW_DIR, 'features', slug);
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  };
  feature('perm', {
    'CONCEPT.md': '# perm\n\nStatus: approved\n\n## 目的\n\n角色與權限。\n',
    'SPEC.md': '# perm\n\nStatus: draft\n',
    'TASKS.md': '- [x] PERM-1 roles (files: src/auth/)\n',
  });
  feature('customers', {
    'CONCEPT.md': '# customers\n\nStatus: approved\n\n## 目的\n\n顧客列表 | 搜尋。\n\n## 動機\n',
    'SPEC.md': '# customers\n\nStatus: approved\n',
    'TASKS.md': [
      '- [ ] CUST-1 list',
      '  - [x] CUST-1.1 api (after: PERM-1) (files: src/customers/api/)',
      '  - [ ] CUST-1.2 ui (after: CUST-1.1, NOPE-9) (files: src/customers/, src/types.ts)',
      '',
    ].join('\n'),
  });
  feature('billing', { 'CONCEPT.md': '# billing\n\n## 目的\n' });
  return root;
}

test('index: rows come from CONCEPT, SPEC and TASKS', () => {
  const rows = featureIndex(repo());
  assert.deepEqual(rows, [
    { slug: 'billing', purpose: '', status: 'planned', code: [], dependsOn: [], signoff: 'missing' },
    {
      slug: 'customers',
      purpose: '顧客列表 | 搜尋。',
      status: 'active',
      code: ['src/customers/', 'src/types.ts'],
      dependsOn: ['perm'],
      signoff: 'approved',
    },
    { slug: 'perm', purpose: '角色與權限。', status: 'done', code: ['src/auth/'], dependsOn: [], signoff: 'approved' }, // its SPEC says draft: not read
  ]);
});

test('index: rendered table is deterministic markdown', () => {
  const rows = featureIndex(repo());
  const md = renderIndex([...rows].reverse());
  assert.equal(md, renderIndex(rows), 'row order does not depend on input order');
  assert.ok(md.startsWith('# INDEX\n\n<!-- Generated by cto. Do not edit: run cto index. -->\n'));
  assert.match(md, /Read the row of the feature you work on.*## Interface/);
  assert.match(md, /^\| Feature \| Status \| Purpose \| Code \| Depends on \| Sign-off \|$/m);
  assert.match(md, /^\| customers \| active \| 顧客列表 \\\| 搜尋。 \| src\/customers\/, src\/types\.ts \| perm \| approved \|$/m);
  assert.match(md, /^\| billing \| planned \|  \|  \|  \| missing \|$/m);
  assert.ok(md.endsWith('|\n') && !md.includes('\r'), 'LF, trailing newline');
});

test('index: writeIndex writes only on change; indexStale follows TASKS.md edits', () => {
  const root = repo();
  const path = join(root, FLOW_DIR, 'INDEX.md');
  assert.equal(indexStale(root), true, 'missing file while features exist');
  assert.deepEqual(writeIndex(root), { path: `${FLOW_DIR}/INDEX.md`, changed: true });
  assert.equal(readFileSync(path, 'utf8'), renderIndex(featureIndex(root)));
  assert.equal(writeIndex(root).changed, false);
  assert.equal(indexStale(root), false);

  writeFileSync(join(root, FLOW_DIR, 'features', 'perm', 'TASKS.md'), '- [ ] PERM-1 roles (files: src/auth/)\n');
  assert.equal(indexStale(root), true);
  assert.equal(writeIndex(root).changed, true);
  assert.match(readFileSync(path, 'utf8'), /^\| perm \| active \|/m);

  const empty = mkdtempSync(join(tmpdir(), 'cto-index-empty-'));
  assert.deepEqual(writeIndex(empty), { path: `${FLOW_DIR}/INDEX.md`, changed: false });
  assert.equal(indexStale(empty), false);
  assert.equal(existsSync(join(empty, FLOW_DIR)), false, 'no features: nothing created');
});
