import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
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

/** A repo at the base commit: the task (files: src/a.mjs, src/a.test.mjs), its code and tests, one unrelated test. */
function repo(extra: Record<string, string> = {}, accept = ACCEPT): string {
  const root = mkdtempSync(join(TMP, 'repo-'));
  const files: Record<string, string> = {
    '.gitignore': 'node_modules/\n.cto-brain.json*\n',
    [TASK_FILE]: tasksMd('src/a.mjs, src/a.test.mjs', accept),
    'src/a.mjs': BASE_CODE,
    'src/a.test.mjs': ADD_TEST,
    'src/other.test.mjs': PASS_TEST,
    ...extra,
  };
  for (const [f, body] of Object.entries(files)) write(root, f, body);
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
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
  assert.match(r.lines.join('\n'), /red_proven/);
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
  assert.equal(loadBrain(root).red, undefined, 'nothing recorded');
});

test('cto red: a new test that also fails on the new code is red_control_failed', async () => {
  const root = repo();
  write(root, 'src/a.mjs', NEW_CODE);
  write(root, 'src/a.test.mjs', ADD_TEST + "test('wrong', () => assert.equal(add(2, 2), 5));\n");
  const r = await red(root, 'P-1', RUN);
  assert.equal(r.code, 1);
  assert.match(r.lines.join('\n'), /red_control_failed/);
  assert.equal(loadBrain(root).red, undefined);
});

test('cto red: with no related test change it is red_no_tests', async () => {
  const root = repo();
  write(root, 'src/a.mjs', NEW_CODE);
  const r = await red(root, 'P-1', RUN);
  assert.equal(r.code, 1);
  assert.match(r.lines.join('\n'), /red_no_tests/);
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
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(git(root, 'status', '--porcelain'), statusBefore);
  assert.ok(indexBefore.equals(readFileSync(join(root, '.git', 'index'))), '.git/index bytes unchanged');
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

test('cto red: a command still running past the total budget is red_timeout, its process tree is killed and the copy deleted', async () => {
  const pidFile = join(TMP, 'pid.txt');
  process.env.PIDFILE = pidFile;
  const root = repo({}, `node -e "require('fs').writeFileSync(process.env.PIDFILE, String(process.pid)); setInterval(() => {}, 1000)"`);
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

test('cto red: a brain save from a hook that read the brain during the run keeps the red record', async () => {
  // The control run sleeps first, so the other hook's read happens before the record is written.
  const root = repo({}, 'node -e "setTimeout(() => {}, 700)" && node --test src/a.test.mjs');
  prove(root);
  const running = red(root, 'P-1', RUN);
  await sleep(300);
  const snapshot = loadBrain(root);
  assert.equal(snapshot.red, undefined, 'the other hook read the brain before the proof was written');
  const r = await running;
  assert.equal(r.code, 0, r.lines.join('\n'));
  saveKeeping(root, snapshot);
  assert.ok(loadBrain(root).red?.['proof:P-1'], 'the red record survives the later save');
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
