import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadBrain, recordRed, saveKeeping } from './brain.js';
import { red } from './red.js';

// node --test sets this for the files it runs; a nested node --test then reports to the outer runner and exits 0 even
// when its tests fail, which would make every acceptance command look green.
delete process.env.NODE_TEST_CONTEXT;
// Every temp folder of this file lives under one private dir, so "no cto-red-* left" can be checked exactly.
const TMP = mkdtempSync(join(tmpdir(), 'red-test-'));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = TMP;
process.env.APPDATA = join(TMP, 'appdata'); // never read the developer's real keys and prefs
const gitConfig = join(TMP, 'gitconfig'); // never read the developer's git config (a global hooksPath breaks the repos)
writeFileSync(gitConfig, '');
process.env.GIT_CONFIG_GLOBAL = gitConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const RUN = { lang: 'en' as const };
const FEATURE = 'proof';
const TASK_FILE = `docs/cto_jev/features/${FEATURE}/TASKS.md`;
const ACCEPT = 'node --test src/a.test.mjs';
const tasksMd = (files: string, accept: string) => `# proof TASKS\n\n- [ ] P-1 add sub (files: ${files})\n  驗收: ${accept}\n`;
const ADD_TEST = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './a.mjs';\n\ntest('add', () => assert.equal(add(1, 2), 3));\n";
const NEW_TEST = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add, sub } from './a.mjs';\n\ntest('add', () => assert.equal(add(1, 2), 3));\ntest('sub', () => assert.equal(sub(5, 2), 3));\n";
const PASS_TEST = "import { test } from 'node:test';\ntest('passes', () => {});\n";
const BASE_CODE = 'export const add = (a, b) => a + b;\n';
const NEW_CODE = 'export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const write = (root: string, rel: string, body: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
};
const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const leftover = () => readdirSync(TMP).filter((n) => n.startsWith('cto-red-'));

/** Removes a tree the way red.ts does: links first, so a junction's target is never walked into. */
function dropTree(dir: string): void {
  if (!existsSync(dir)) return;
  const links: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) links.push(p);
      else if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  for (const l of links) {
    try { unlinkSync(l); } catch { rmdirSync(l); }
  }
  rmSync(dir, { recursive: true, force: true });
}
after(() => dropTree(TMP));

/** The base files of a repo: the task (files: src/a.mjs, src/a.test.mjs), its code and tests, one unrelated test. */
const baseFiles = (accept: string): Record<string, string> => ({
  '.gitignore': 'node_modules/\n.cto-brain.json*\n',
  [TASK_FILE]: tasksMd('src/a.mjs, src/a.test.mjs', accept),
  'src/a.mjs': BASE_CODE,
  'src/a.test.mjs': ADD_TEST,
  'src/other.test.mjs': PASS_TEST,
});

// A git init and commit cost ~300 ms on Windows: the default base is committed once, and each repo copies it.
let template: string | undefined;
/** A repo at the base commit, with `extra` files and the task's acceptance command. */
function repo(extra: Record<string, string> = {}, accept = ACCEPT): string {
  if (!template) {
    template = mkdtempSync(join(TMP, 'template-'));
    for (const [f, body] of Object.entries(baseFiles(ACCEPT))) write(template, f, body);
    git(template, 'init', '-q');
    git(template, 'add', '-A');
    git(template, 'commit', '-qm', 'init');
  }
  const root = mkdtempSync(join(TMP, 'repo-'));
  cpSync(template, root, { recursive: true, preserveTimestamps: true });
  const base = baseFiles(ACCEPT);
  const changed = Object.entries({ ...baseFiles(accept), ...extra }).filter(([f, body]) => base[f] !== body);
  if (!changed.length) return root;
  for (const [f, body] of changed) write(root, f, body);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--amend', '-m', 'init');
  return root;
}

/** The task's change: the new code and a test of it, uncommitted. */
function prove(root: string): void {
  write(root, 'src/a.mjs', NEW_CODE);
  write(root, 'src/a.test.mjs', NEW_TEST);
}

test('cto red: a new test that fails on the old code and passes on the new is red_proven and recorded as feature:id', async () => {
  const root = repo();
  prove(root);
  const r = await red(root, 'P-1', RUN);
  assert.equal(r.code, 0, r.lines.join('\n'));
  // The user-facing line names the task and says what was proven, without the message key.
  assert.match(r.lines.join('\n'), /^\[cto\] P-1: the new test fails/);
  assert.doesNotMatch(r.lines.join('\n'), /red_proven/);
  assert.ok(loadBrain(root).red?.['proof:P-1'], 'the brain holds a red record under proof:P-1');
});

test('cto red: a test that also passes on the old code is red_not_red, names the command and the test file, and records nothing', async () => {
  const root = repo();
  write(root, 'src/a.test.mjs', ADD_TEST + "test('add again', () => assert.equal(add(2, 2), 4));\n");
  const r = await red(root, 'P-1', RUN);
  const text = r.lines.join('\n');
  assert.equal(r.code, 1);
  assert.match(text, /red_not_red/);
  assert.ok(text.includes(ACCEPT), 'names the acceptance command');
  assert.ok(text.includes('src/a.test.mjs'), 'names the test file run');
  // Node 22 prints TAP to a pipe, Node 23+ the spec reporter.
  assert.match(text, /(✔|(?<!not )\bok \d+ -) add again/, 'shows the output of the red run, which passed the new test');
  assert.equal(loadBrain(root).red, undefined, 'nothing recorded');
});

test('cto red: a new test that also fails on the new code is red_control_failed', async () => {
  const root = repo();
  write(root, 'src/a.mjs', NEW_CODE);
  write(root, 'src/a.test.mjs', ADD_TEST + "test('wrong', () => assert.equal(add(2, 2), 5));\n");
  const r = await red(root, 'P-1', RUN);
  assert.equal(r.code, 1);
  assert.match(r.lines.join('\n'), /red_control_failed/);
  assert.match(r.lines.join('\n'), /"red_first": false/, 'says how to turn the check off when the tests cannot run in a copy');
  assert.match(r.lines.join('\n'), /(✖|\bnot ok \d+ -) wrong/, 'shows the output of the failing control run');
  assert.equal(loadBrain(root).red, undefined);
});

test('cto red: with no related test change it is red_no_tests', async () => {
  const root = repo();
  write(root, 'src/a.mjs', NEW_CODE);
  const r = await red(root, 'P-1', RUN);
  assert.equal(r.code, 1);
  assert.match(r.lines.join('\n'), /red_no_tests/);
  assert.doesNotMatch(r.lines.join('\n'), /none/, 'no "none" placeholder when no test file changed');
  assert.match(r.lines.join('\n'), /No test file changed at all/);
});

test('cto red: a related test deleted in the working tree is not run, so it is red_no_tests, and is named as deleted, not as an unrelated change', async () => {
  const root = repo();
  write(root, 'src/a.mjs', NEW_CODE);
  unlinkSync(join(root, 'src/a.test.mjs'));
  const r = await red(root, 'P-1', RUN);
  const text = r.lines.join('\n');
  assert.equal(r.code, 1, text);
  assert.match(text, /red_no_tests/);
  assert.match(text, /deleted in the working tree/, 'says the related test was deleted');
  assert.ok(text.includes('src/a.test.mjs'), 'names the deleted file');
  assert.doesNotMatch(text, /not in the task's \(files:\)/, 'gives no unrelated-file reason for it');
});

test('cto red: the same task id in two features is refused as ambiguous and proves neither', async () => {
  const root = repo({ 'docs/cto_jev/features/other/TASKS.md': tasksMd('src/a.mjs, src/a.test.mjs', ACCEPT) });
  prove(root);
  const r = await red(root, 'P-1', RUN);
  assert.equal(r.code, 1, r.lines.join('\n'));
  assert.match(r.lines.join('\n'), /more than one feature/);
  assert.equal(loadBrain(root).red, undefined, 'nothing recorded');
});

test('cto red: --base that is not a commit gives the detail in the chosen language', async () => {
  const root = repo();
  prove(root);
  const en = await red(root, 'P-1', { ...RUN, base: 'nosuchcommit' });
  assert.match(en.lines.join('\n'), /--base nosuchcommit is not a commit/);
  const zh = await red(root, 'P-1', { lang: 'zh-TW', base: 'nosuchcommit' });
  assert.match(zh.lines.join('\n'), /--base nosuchcommit 不是 commit/);
  assert.doesNotMatch(zh.lines.join('\n'), /is not a commit/);
});

test('cto red: an unrelated changed test file is red_no_tests and the message names it', async () => {
  const root = repo();
  write(root, 'src/a.mjs', NEW_CODE);
  write(root, 'src/b.test.mjs', PASS_TEST);
  const r = await red(root, 'P-1', RUN);
  assert.equal(r.code, 1);
  assert.match(r.lines.join('\n'), /red_no_tests/);
  assert.ok(r.lines.join('\n').includes('src/b.test.mjs'), 'lists the excluded test file');
});

test('cto red: an unknown task id is red_no_task', async () => {
  const root = repo();
  const r = await red(root, 'NOPE-9', RUN);
  assert.equal(r.code, 1);
  assert.match(r.lines.join('\n'), /red_no_task/);
});

test('cto red: a manual acceptance is red_no_accept', async () => {
  const root = repo({}, 'manual: open the page @ index.html');
  prove(root);
  const r = await red(root, 'P-1', RUN);
  assert.equal(r.code, 1);
  assert.match(r.lines.join('\n'), /red_no_accept/);
});

test('cto red leaves the git status, the .git/index, the tmp folder and the node_modules target as they were', async () => {
  const root = repo({ 'node_modules/marker.txt': 'keep me' });
  prove(root);
  const statusBefore = git(root, 'status', '--porcelain');
  const indexBefore = readFileSync(join(root, '.git', 'index'));
  const r = await red(root, 'P-1', RUN);
  // Read before any git status: status itself may rewrite .git/index, which would hide a change red made.
  const indexAfter = readFileSync(join(root, '.git', 'index'));
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.ok(indexBefore.equals(indexAfter), '.git/index bytes unchanged');
  assert.equal(git(root, 'status', '--porcelain'), statusBefore);
  assert.deepEqual(leftover(), [], 'no cto-red-* left in tmpdir');
  assert.equal(readFileSync(join(root, 'node_modules', 'marker.txt'), 'utf8'), 'keep me', 'the node_modules target survives');
});

test('cto red --keep prints the path of a folder that exists, and the copy links the untracked node_modules', async () => {
  const root = repo({ 'node_modules/marker.txt': 'keep me' });
  prove(root);
  const r = await red(root, 'P-1', { ...RUN, keep: true });
  const copy = r.copy ?? '';
  try {
    assert.equal(r.code, 0, r.lines.join('\n'));
    assert.ok(copy && existsSync(copy), 'the kept folder exists');
    assert.ok(r.lines.join('\n').includes(copy), 'the path is printed');
    assert.equal(readFileSync(join(copy, 'red', 'node_modules', 'marker.txt'), 'utf8'), 'keep me');
  } finally {
    dropTree(copy);
  }
});

test('cto red: the red run and the control run see only the related test file and the one the acceptance command names', async () => {
  const root = repo({ 'src/named.test.mjs': PASS_TEST }, 'node --test src/a.test.mjs src/named.test.mjs');
  prove(root);
  const r = await red(root, 'P-1', { ...RUN, keep: true });
  const copy = r.copy ?? '';
  try {
    assert.equal(r.code, 0, r.lines.join('\n'));
    assert.deepEqual(readdirSync(join(copy, 'red', 'src')).sort(), ['a.mjs', 'a.test.mjs', 'named.test.mjs']);
    assert.deepEqual(readdirSync(join(copy, 'control', 'src')).sort(), ['a.mjs', 'a.test.mjs', 'named.test.mjs']);
  } finally {
    dropTree(copy);
  }
});

const DOCS = 'docs/cto_jev/features/x/SPEC.md';
const DOC_MARK = 'marker-PROOF-21';
const DOC_ACCEPT = `node --test src/a.test.mjs && grep -q ${DOC_MARK} ${DOCS}`;
/**
 * An untracked planning doc: no file under docs/cto_jev/ is tracked (repo() commits the task file, so it is untracked
 * in a new commit), and .git/info/exclude keeps the folder out of git, as a real repo does.
 */
function untrackedDocs(root: string, body = `# x SPEC\n\n${DOC_MARK}\n`): void {
  git(root, 'rm', '-r', '-q', '--cached', 'docs/cto_jev');
  git(root, 'commit', '-qm', 'docs untracked');
  write(root, DOCS, body);
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'docs/cto_jev/\n', { flag: 'a' });
}

test('cto red: an untracked docs/cto_jev/ is copied into both copies, so an acceptance command can grep the planning doc', async () => {
  const root = repo({}, DOC_ACCEPT);
  untrackedDocs(root);
  prove(root);
  const r = await red(root, 'P-1', { ...RUN, keep: true });
  const copy = r.copy ?? '';
  try {
    // Exit 0 means the control run's grep found the doc, so the acceptance command ran there.
    assert.equal(r.code, 0, r.lines.join('\n'));
    for (const side of ['control', 'red']) {
      const f = join(copy, side, DOCS);
      assert.ok(existsSync(f), `${side} holds the doc`);
      assert.ok(!lstatSync(f).isSymbolicLink(), `${side} holds a copy, not a link`);
      assert.match(readFileSync(f, 'utf8'), new RegExp(DOC_MARK));
    }
  } finally {
    dropTree(copy);
  }
});

test('cto red: an acceptance command that writes the untracked docs changes only the copy, never the working tree', async () => {
  const body = `# x SPEC\n\n${DOC_MARK}\n`;
  const root = repo({}, `node --test src/a.test.mjs && echo tamper >> ${DOCS}`);
  untrackedDocs(root, body);
  prove(root);
  const r = await red(root, 'P-1', RUN);
  // Exit 0 means the control run's append succeeded, so the command ran there.
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(readFileSync(join(root, DOCS), 'utf8'), body, 'the working tree doc is unchanged');
});

test('cto red: a tracked docs/cto_jev/ still comes from git, so the red run sees the committed doc and the control sees the working tree', async () => {
  const root = repo({ [DOCS]: '# x SPEC\n\nOLD\n' }, 'node --test src/a.test.mjs');
  prove(root);
  write(root, DOCS, '# x SPEC\n\nNEW\n');
  const r = await red(root, 'P-1', { ...RUN, keep: true });
  const copy = r.copy ?? '';
  try {
    assert.equal(r.code, 0, r.lines.join('\n'));
    assert.match(readFileSync(join(copy, 'red', DOCS), 'utf8'), /OLD/, 'red copy: the committed doc');
    assert.match(readFileSync(join(copy, 'control', DOCS), 'utf8'), /NEW/, 'control copy: the working tree doc');
  } finally {
    dropTree(copy);
  }
});

// Passes only when the control run finds no doc at the path: exit 0 here means this command ran and saw no linked doc.
const DOC_ABSENT = `node --test src/a.test.mjs && node -e "process.exit(require('fs').existsSync('${DOCS}') ? 1 : 0)"`;
for (const linkRel of ['docs/cto_jev', 'docs']) {
  test(`cto red: a ${linkRel} that is a junction is not copied, so the folder it points to never reaches a copy`, async () => {
    const root = repo({}, DOC_ABSENT);
    git(root, 'rm', '-r', '-q', '--cached', 'docs/cto_jev');
    git(root, 'commit', '-qm', 'docs untracked');
    writeFileSync(join(root, '.git', 'info', 'exclude'), `${linkRel}/\n`, { flag: 'a' });
    write(root, DOCS, `# x SPEC\n\n${DOC_MARK}\n`);
    prove(root);
    // The junction's target holds the real files; a copy of the whole linked folder stands in for the outside folder.
    const target = join(TMP, `linked-${linkRel.replace('/', '-')}`);
    cpSync(join(root, linkRel), target, { recursive: true });
    rmSync(join(root, linkRel), { recursive: true, force: true });
    symlinkSync(target, join(root, linkRel), process.platform === 'win32' ? 'junction' : 'dir');
    const r = await red(root, 'P-1', { ...RUN, keep: true });
    const copy = r.copy ?? '';
    try {
      // Exit 0 means the control run's acceptance command ran and passed, so the absence checks below are real.
      assert.equal(r.code, 0, r.lines.join('\n'));
      assert.ok(!existsSync(join(copy, 'control', DOCS)), 'control copy: the linked doc is not copied');
      assert.ok(!existsSync(join(copy, 'red', DOCS)), 'red copy: the linked doc is not copied');
    } finally {
      dropTree(copy);
    }
  });
}

test('cto red: a command still running past the total budget is red_timeout, its process tree is killed and the copy deleted', async () => {
  const pidFile = join(TMP, 'pid.txt');
  process.env.PIDFILE = pidFile;
  // The `; true` keeps the shell alive as the parent of node: a shell that execs its only command would make the pid
  // the shell's own, and killing just the direct child would then pass without touching node.
  const root = repo({}, `node -e "require('fs').writeFileSync(process.env.PIDFILE, String(process.pid)); setInterval(() => {}, 1000)" ; true`);
  prove(root);
  try {
    const r = await red(root, 'P-1', { ...RUN, budgetMs: 4000 });
    assert.equal(r.code, 1);
    assert.match(r.lines.join('\n'), /red_timeout/);
    assert.ok(existsSync(pidFile), 'the command started, so there is a process to kill');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const alive = () => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; } };
    for (let i = 0; i < 30 && alive(); i++) await sleep(100);
    assert.equal(alive(), false, 'the process is gone');
    assert.deepEqual(leftover(), [], 'no cto-red-* left in tmpdir');
  } finally {
    delete process.env.PIDFILE;
  }
});

test('cto red: the time the copies take counts toward the budget, so a slow checkout is red_timeout', async () => {
  // A smudge filter that sleeps 2 s per checkout: the control and red copies take ~4 s, past the 3 s budget.
  const root = repo({ '.gitattributes': 'src/a.mjs filter=slow' });
  git(root, 'config', 'filter.slow.smudge', 'node -e "setTimeout(() => process.stdin.pipe(process.stdout), 2000)"');
  prove(root);
  const r = await red(root, 'P-1', { ...RUN, budgetMs: 3000 });
  assert.equal(r.code, 1, r.lines.join('\n'));
  assert.match(r.lines.join('\n'), /red_timeout/);
});

test('cto red --keep: a timeout does not say the copy was deleted, because it is kept', async () => {
  const root = repo({}, 'node -e "setInterval(() => {}, 1000)"');
  prove(root);
  const r = await red(root, 'P-1', { ...RUN, budgetMs: 750, keep: true });
  try {
    assert.equal(r.code, 1);
    assert.match(r.lines.join('\n'), /red_timeout/);
    assert.doesNotMatch(r.lines.join('\n'), /deleted/);
    assert.ok(r.copy && existsSync(r.copy), 'the kept folder exists');
  } finally {
    dropTree(r.copy ?? '');
  }
});

// Off Windows the command always runs under /bin/sh, so there is no Git Bash lookup to test.
test('cto red: the acceptance command runs in Git Bash found through git --exec-path when the Program Files variables are missing', { skip: process.platform !== 'win32' }, async () => {
  // `test -d /` is a sh command: cmd.exe would not know it, so a pass means the shell was Git Bash.
  const keys = ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'] as const;
  const saved = keys.map((k) => process.env[k]);
  for (const k of keys) delete process.env[k];
  const root = repo({}, 'test -d / && node --test src/a.test.mjs');
  prove(root);
  try {
    const r = await red(root, 'P-1', RUN);
    assert.equal(r.code, 0, r.lines.join('\n'));
  } finally {
    keys.forEach((k, i) => { if (saved[i] !== undefined) process.env[k] = saved[i]; });
  }
});

test('cto red: the output of a failing run keeps its last line when the run writes a large line before it', async () => {
  // The big line is one 3-byte character repeated, so a byte cut lands inside a character.
  const root = repo({}, `node -e "process.stdout.write('\\u5b57'.repeat(30000) + '\\nend\\n'); process.exitCode = 1"`);
  prove(root);
  const r = await red(root, 'P-1', RUN);
  // The first line is the message, which repeats the command; the output follows it.
  const output = r.lines.slice(1).join('\n');
  assert.match(r.lines[0], /red_control_failed/);
  assert.ok(output.includes('end'), 'the last line is kept');
  assert.doesNotMatch(output, /�/, 'no piece of a character from the cut');
});

test('cto red: a TAP "not ok" line stays in the output when a long stack follows it', async () => {
  const frames = "for (let i = 0; i < 60; i++) console.log('    at frame ' + i);";
  const root = repo({}, `node -e "console.log('not ok 1 - target'); ${frames} console.log('ok 2 - later'); process.exitCode = 1"`);
  prove(root);
  const r = await red(root, 'P-1', RUN);
  // Skip the message line: it repeats the command, which contains the same text.
  assert.match(r.lines[0], /red_control_failed/);
  assert.ok(r.lines.slice(1).some((l) => l === 'not ok 1 - target'), 'the failing line is kept beside the tail');
});

test('cto red: a long stdout line with no break does not cost stderr its first line', async () => {
  // The stdout line empties its window; the stderr line comes after it and must keep its own window.
  const root = repo({}, `node -e "process.stdout.write('x'.repeat(40000)); setTimeout(() => { process.stderr.write('stderr first\\\\n'); process.stdout.write('\\\\nend\\\\n'); process.exitCode = 1 }, 200)"`);
  prove(root);
  const r = await red(root, 'P-1', RUN);
  assert.match(r.lines[0], /red_control_failed/);
  assert.ok(r.lines.includes('stderr first'), `stderr line kept: ${r.lines.slice(1).join('\n').slice(0, 300)}`);
  assert.ok(r.lines.includes('end'), 'stdout tail kept');
});

test('cto red: stderr and stdout lines keep the order they were written in, so an early warning does not push out the last line', async () => {
  const root = repo({}, `node -e "process.stderr.write('early warning\\\\n'); setTimeout(() => { for (let i = 0; i < 50; i++) console.log('line ' + i); process.exitCode = 1 }, 200)"`);
  prove(root);
  const r = await red(root, 'P-1', RUN);
  assert.match(r.lines[0], /red_control_failed/);
  assert.equal(r.lines.at(-1), 'line 49', `last line: ${r.lines.slice(-3).join(' | ')}`);
});

test('cto red: a suite with many passing lines shows its failing line and none of the passing ones', async () => {
  const root = repo({}, `node -e "for (let i = 1; i <= 150; i++) console.log('ok ' + i + ' - pass'); console.log('not ok 151 - target'); for (let i = 0; i < 60; i++) console.log('    at frame ' + i); process.exitCode = 1"`);
  prove(root);
  const r = await red(root, 'P-1', RUN);
  assert.match(r.lines[0], /red_control_failed/);
  assert.ok(r.lines.includes('not ok 151 - target'), 'the failing line is kept');
  assert.equal(r.lines.filter((l) => /^ok \d+ - pass$/.test(l)).length, 0, `no passing line is shown: ${r.lines.length} lines`);
});

test('cto red: a failure line written after the command has exited, through a process it started, is still in the output', async () => {
  // The command exits at once, but a detached process it started keeps the pipe open and writes its line 300 ms later.
  const root = repo({}, `node -e "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => console.log(\\"not ok 1 - late\\"), 300)'], { stdio: 'inherit', detached: true }).unref(); process.exitCode = 1"`);
  prove(root);
  const r = await red(root, 'P-1', RUN);
  assert.match(r.lines[0], /red_control_failed/);
  assert.ok(r.lines.slice(1).some((l) => l === 'not ok 1 - late'), 'the line written after the command exited is kept');
});

// The CLI runs from the built dist folder, beside this test file.
const CLI = join(dirname(fileURLToPath(import.meta.url)), 'index.js');
const cli = (root: string, ...args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, CTO_NO_UPDATE_CHECK: '1' } });

test('cto red --base with no value prints usage and fails, instead of silently using HEAD', () => {
  const root = repo();
  prove(root);
  const r = cli(root, 'red', 'P-1', '--base');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /Usage|用法/);
});

test('cto red --base=<sha> is read like --base <sha>', () => {
  const root = repo();
  const turnBase = git(root, 'rev-parse', 'HEAD').trim();
  prove(root);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'turn');
  const r = cli(root, 'red', 'P-1', `--base=${turnBase}`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /P-1/);
});

test('cto red: a brain save from a hook that read the brain during the run keeps the red record', async () => {
  // The control run holds until the test has read the brain, so the other hook's read happens before the record is written.
  const mark = join(TMP, 'brain-mark');
  const go = join(TMP, 'brain-go');
  process.env.BRAIN_MARK = mark;
  process.env.BRAIN_GO = go;
  const root = repo({}, "node -e \"require('fs').writeFileSync(process.env.BRAIN_MARK, ''); const w = () => { if (!require('fs').existsSync(process.env.BRAIN_GO)) setTimeout(w, 10) }; w()\" && node --test src/a.test.mjs");
  prove(root);
  const running = red(root, 'P-1', RUN);
  try {
    for (let i = 0; i < 500 && !existsSync(mark); i++) await sleep(10);
    assert.ok(existsSync(mark), 'the control run reached the handshake');
    const snapshot = loadBrain(root);
    assert.equal(snapshot.red, undefined, 'the other hook read the brain before the proof was written');
    writeFileSync(go, '');
    const r = await running;
    assert.equal(r.code, 0, r.lines.join('\n'));
    saveKeeping(root, snapshot);
    assert.ok(loadBrain(root).red?.['proof:P-1'], 'the red record survives the later save');
  } finally {
    writeFileSync(go, '');
    delete process.env.BRAIN_MARK;
    delete process.env.BRAIN_GO;
  }
});

test('cto red --base: a change and its tick committed after the base commit is proven with --base', async () => {
  const root = repo();
  const turnBase = git(root, 'rev-parse', 'HEAD').trim();
  prove(root);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'turn');
  const r = await red(root, 'P-1', { ...RUN, base: turnBase });
  assert.equal(r.code, 0, r.lines.join('\n'));
  // Without --base the base is HEAD, which already holds the change, so there is no test change to prove.
  const noBase = await red(root, 'P-1', RUN);
  assert.match(noBase.lines.join('\n'), /red_no_tests/);
});

// ---------- stop check: a ticked task with an acceptance command and no red record blocks the stop ----------

const RED_RE = /cto red P-1 --base [0-9a-f]{7,}/;
const PLAIN = [' ', 'x'].map((box) => `# proof TASKS\n\n- [${box}] P-1 add sub\n  驗收: ${ACCEPT}\n`) as [string, string];
const taskDoc = (box: string, title: string, accept = `  驗收: ${ACCEPT}`) => `# proof TASKS\n\n- [${box}] ${title}\n${accept}\n`;
const CODE = { code: true };

type Change = { code?: boolean; test?: boolean; untracked?: boolean; config?: Record<string, unknown> };
/** A repo committed with each file's `base` text, then each `work` text and the turn's change written on top. */
function stopRepo(files: Record<string, [string, string]>, change: Change = {}): string {
  const root = mkdtempSync(join(TMP, 'stop-'));
  git(root, 'init', '-q');
  write(root, 'src/a.mjs', BASE_CODE);
  write(root, 'src/a.test.mjs', ADD_TEST);
  for (const [file, [base]] of Object.entries(files)) write(root, file, base);
  if (change.config) write(root, '.cto.json', JSON.stringify(change.config));
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  for (const [file, [, work]] of Object.entries(files)) write(root, file, work);
  if (change.code) write(root, 'src/a.mjs', NEW_CODE);
  if (change.test) write(root, 'src/a.test.mjs', NEW_TEST);
  if (change.untracked) write(root, 'src/extra.mjs', 'export const extra = 1;\n');
  return root;
}

const noul = (v: number) => ({ type: 'noul', noul: v });
/** Runs the claude stop hook with Jev stubbed. `calls` and `jevAsked` show whether Jev was asked; `text` is the hook output. */
async function stop(root: string, lastMessage = 'Done.') {
  const { agentStop } = await import('./hooks.js');
  const { agents } = await import('./agents.js');
  process.env.CTO_NO_UPDATE_CHECK = '1';
  for (const k of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'CTO_FAILOVER']) delete process.env[k];
  Object.assign(process.env, { OPENROUTER_API_KEY: 'k', CTO_PROVIDER: 'openrouter' });
  const bodies: string[] = [];
  globalThis.fetch = (async (_u: string, init: any) => {
    bodies.push(String(init?.body));
    return new Response(JSON.stringify({ model: 'jev', answers: { destructive_command: noul(0.01), done_unverified: noul(0.1) }, usage: { input_tokens: 1, output_tokens: 1 } }));
  }) as any;
  const out = await agentStop(agents.claude, { sessionId: 'S', cwd: root, lastMessage, stopHookActive: false }, { root, lang: 'en' });
  return { code: out.code, text: JSON.stringify(out), calls: bodies.length, jevAsked: bodies.join('\n') };
}

test('stop: a ticked P-1 with a code change and no red record is blocked with `cto red P-1 --base`, and Jev is still asked done_unverified', async () => {
  const r = await stop(stopRepo({ [TASK_FILE]: PLAIN }, CODE));
  assert.ok(r.calls > 0, 'Jev was asked');
  assert.match(r.jevAsked, /done_unverified/);
  assert.equal(r.code, 2);
  assert.match(r.text, RED_RE);
});

test('stop: a red record for the task lets the tick through, and Jev still judges it', async () => {
  assert.match((await stop(stopRepo({ [TASK_FILE]: PLAIN }, CODE))).text, RED_RE, 'control blocks');
  const root = stopRepo({ [TASK_FILE]: PLAIN }, CODE);
  recordRed(root, `${FEATURE}:P-1`);
  const r = await stop(root);
  assert.ok(r.calls > 0, 'Jev was asked');
  assert.doesNotMatch(r.text, /cto red/);
});

test('stop: a `(no-red: 重構)` on the task line lets the tick through', async () => {
  assert.match((await stop(stopRepo({ [TASK_FILE]: PLAIN }, CODE))).text, RED_RE, 'control blocks');
  const r = await stop(stopRepo({ [TASK_FILE]: [PLAIN[0], taskDoc('x', 'P-1 add sub (no-red: 重構)')] }, CODE));
  assert.ok(r.calls > 0, 'Jev was asked');
  assert.doesNotMatch(r.text, /cto red/);
});

test('stop: a no-red marker quoted in inline code does not count, so the tick still blocks', async () => {
  const r = await stop(stopRepo({ [TASK_FILE]: [PLAIN[0], taskDoc('x', 'P-1 add sub 標成 `(no-red: 重構)`')] }, CODE));
  assert.ok(r.calls > 0, 'Jev was asked');
  assert.match(r.text, RED_RE);
});

test('stop: a manual acceptance never blocks for a red proof', async () => {
  const manual = '  驗收: manual: 看 sub 頁 @ docs';
  assert.match((await stop(stopRepo({ [TASK_FILE]: PLAIN }, CODE))).text, RED_RE, 'control blocks');
  const r = await stop(stopRepo({ [TASK_FILE]: [taskDoc(' ', 'P-1 add sub', manual), taskDoc('x', 'P-1 add sub', manual)] }, CODE));
  assert.doesNotMatch(r.text, /cto red/);
});

test('stop: a dropped task reported in the final message never blocks for a red proof', async () => {
  assert.match((await stop(stopRepo({ [TASK_FILE]: PLAIN }, CODE))).text, RED_RE, 'control blocks');
  const dropped = 'P-1 add sub (dropped: not needed)';
  const r = await stop(stopRepo({ [TASK_FILE]: [taskDoc(' ', dropped), taskDoc('x', dropped)] }, CODE), 'P-1 dropped: not needed.');
  assert.doesNotMatch(r.text, /cto red/);
});

test('stop: a parent line without its own acceptance line never blocks for a red proof', async () => {
  assert.match((await stop(stopRepo({ [TASK_FILE]: PLAIN }, CODE))).text, RED_RE, 'control blocks');
  const child = `  - [ ] P-1.1 sub\n    驗收: ${ACCEPT}\n`;
  const r = await stop(stopRepo({ [TASK_FILE]: [`# proof TASKS\n\n- [ ] P-1 add sub\n${child}`, `# proof TASKS\n\n- [x] P-1 add sub\n${child}`] }, CODE));
  assert.ok(r.calls > 0, 'Jev was asked');
  assert.doesNotMatch(r.text, /cto red/);
});

test('stop: a checklist .md outside docs/cto_jev/features never blocks for a red proof', async () => {
  assert.match((await stop(stopRepo({ [TASK_FILE]: PLAIN }, CODE))).text, RED_RE, 'control blocks');
  const r = await stop(stopRepo({ 'notes/checklist.md': PLAIN }, CODE));
  assert.ok(r.calls > 0, 'Jev was asked');
  assert.doesNotMatch(r.text, /cto red/);
});

test('stop: a turn that only changed a test file does not block for a red proof', async () => {
  assert.match((await stop(stopRepo({ [TASK_FILE]: PLAIN }, CODE))).text, RED_RE, 'control blocks');
  const r = await stop(stopRepo({ [TASK_FILE]: PLAIN }, { test: true }));
  assert.ok(r.calls > 0, 'Jev was asked');
  assert.doesNotMatch(r.text, /cto red/);
});

test('stop: a new untracked code file counts as a code change and blocks', async () => {
  const r = await stop(stopRepo({ [TASK_FILE]: PLAIN }, { untracked: true }));
  assert.ok(r.calls > 0, 'Jev was asked');
  assert.match(r.text, RED_RE);
});

test('stop: stage prototype skips the red check', async () => {
  assert.match((await stop(stopRepo({ [TASK_FILE]: PLAIN }, CODE))).text, RED_RE, 'control blocks');
  const r = await stop(stopRepo({ [TASK_FILE]: PLAIN }, { code: true, config: { stage: 'prototype' } }));
  assert.ok(r.calls > 0, 'Jev was asked');
  assert.doesNotMatch(r.text, /cto red/);
});

test('stop: red_first false skips the red check', async () => {
  assert.match((await stop(stopRepo({ [TASK_FILE]: PLAIN }, CODE))).text, RED_RE, 'control blocks');
  const r = await stop(stopRepo({ [TASK_FILE]: PLAIN }, { code: true, config: { red_first: false } }));
  assert.ok(r.calls > 0, 'Jev was asked');
  assert.doesNotMatch(r.text, /cto red/);
});

test('stop: more than five unproven tasks name five, then the rest in one line', async () => {
  const six = (box: string) => `# proof TASKS\n\n${[1, 2, 3, 4, 5, 6].map((n) => `- [${box}] P-${n} add ${n}\n  驗收: ${ACCEPT}\n`).join('')}`;
  const r = await stop(stopRepo({ [TASK_FILE]: [six(' '), six('x')] }, CODE));
  assert.ok(r.calls > 0, 'Jev was asked');
  assert.equal((r.text.match(/cto red P-\d/g) ?? []).length, 5);
  assert.match(r.text, /… P-6/);
});

test('stop: a command rewritten to manual this turn still needs a red proof', async () => {
  const manual = '  驗收: manual: 看 sub 頁 @ docs';
  const r = await stop(stopRepo({ [TASK_FILE]: [taskDoc(' ', 'P-1 add sub'), taskDoc('x', 'P-1 add sub', manual)] }, CODE));
  assert.ok(r.calls > 0, 'Jev was asked');
  assert.match(r.text, RED_RE);
});

test('stop: a new untracked code file with a non-ASCII name counts as a code change and blocks', async () => {
  const root = stopRepo({ [TASK_FILE]: PLAIN });
  write(root, 'src/功能.mjs', 'export const 功能 = 1;\n');
  const r = await stop(root);
  assert.ok(r.calls > 0, 'Jev was asked');
  assert.match(r.text, RED_RE);
});
