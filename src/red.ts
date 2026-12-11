import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { gitPath, recordRed } from './brain.js';
import { loadTasks, type Task } from './flow.js';
import { t, type Lang } from './i18n.js';
import { isCodeFile, readPlans, TEST_FILE } from './tests.js';
import { isManualAccept } from './turn.js';

export interface RedOptions { base?: string; keep?: boolean; lang: Lang; budgetMs?: number }
export interface RedResult { code: number; lines: string[]; copy?: string }

// The agent's Bash tool stops at 10 minutes; both runs share this budget and the git steps come out of it too.
const BUDGET_MS = 9 * 60_000;
const OLD_COPY_MS = 60 * 60_000;
const MAX_BUFFER = 256 * 1024 * 1024;
// The last lines of an acceptance run, shown when it does not prove the change: enough for one failing test in TAP (Node 22 to a pipe), its YAML block plus the summary.
const TAIL_LINES = 40;
const LINE_CHARS = 2000; // a tail line longer than this is cut, so memory stays bounded
// Result lines (TAP ok / not ok, spec reporter ✔ / ✖) are kept beyond the tail, so a failure is not cut off by a later test or a long stack.
const FAILED = /^\s*(not ok \d+ -|✖ )/;
const RESULT_LINES = 100;
const RESULT_CHARS = 300;
const DOCS_DIR = 'docs/cto_jev';

const git = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) =>
  execFileSync(gitPath(), ['--no-optional-locks', ...args], { cwd, env, encoding: 'utf8', maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'ignore'] });

/** Repo paths as git prints them, with forward slashes and no leading "./". */
const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
const within = (file: string, scope: string) => {
  const s = norm(scope).replace(/\/$/, '');
  return file === s || file.startsWith(s + '/');
};
/** `src/hooks.ts` and `src/hooks.test.ts`: same folder, same stem. */
const sameName = (code: string, test: string) =>
  posix.dirname(code) === posix.dirname(test) && posix.basename(test).replace(TEST_FILE, '') === posix.basename(code).replace(/\.[^.]+$/, '');

/**
 * Changes from base to the working tree: tracked files (commits after base included, uncommitted changes too), then
 * untracked files git does not ignore. node_modules is linked into the copies, never copied, so its paths are left out.
 */
function changedFiles(root: string, sha: string): string[] {
  const tracked = git(root, ['diff', '--name-only', '-z', '--no-renames', sha]).split('\0');
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0');
  return [...new Set([...tracked, ...untracked])].filter((f) => f && !f.split('/').includes('node_modules'));
}

function relatedTests(task: Task, tests: string[], planned: string[]): string[] {
  const scopes = task.files.map(norm);
  if (!scopes.length) return tests; // a task without (files:) has no scope to narrow by: every changed test counts
  const codes = scopes.filter((s) => isCodeFile(s));
  const plan = planned.map(norm);
  return tests.filter((f) => scopes.some((s) => within(f, s)) || plan.some((p) => within(f, p)) || codes.some((c) => sameName(c, f)));
}

/**
 * node_modules folders (depth 3 or less) that git does not track: the copies link them instead of copying, since
 * they are big and the acceptance command needs them.
 */
function untrackedModules(root: string, tracked: string[]): string[] {
  const out: string[] = [];
  const walk = (rel: string, depth: number) => {
    if (depth >= 3) return;
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === '.git') continue;
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.name !== 'node_modules') walk(child, depth + 1);
      else if (!tracked.some((f) => f.startsWith(child + '/'))) out.push(child);
    }
  };
  walk('', 0);
  return out;
}

/** The copy is built from the index of a temp file, so the project's own index is never written. */
function checkout(root: string, index: string, work: string, sha: string, hooks: string): void {
  const env = { ...process.env, GIT_INDEX_FILE: index };
  // An empty hooks folder: no hook the user configured runs during the copy.
  const noHooks = ['-c', `core.hooksPath=${hooks}`];
  git(root, [...noHooks, 'read-tree', sha], env);
  // LFS filters off: the pointer file is written, and git-lfs never fetches into .git/lfs (nothing under .git is written).
  git(root, [...noHooks, '-c', 'filter.lfs.required=false', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.smudge=', `--work-tree=${work}`, 'checkout-index', '-a'], { ...env, GIT_LFS_SKIP_SMUDGE: '1' });
}

function linkModules(root: string, copy: string, modules: string[]): void {
  for (const m of modules) {
    const dst = join(copy, m);
    mkdirSync(dirname(dst), { recursive: true });
    // A junction needs no admin rights on Windows; removeTree unlinks it before anything recursive touches it.
    symlinkSync(join(root, m), dst, process.platform === 'win32' ? 'junction' : 'dir');
  }
}

/**
 * Copies docs/cto_jev/ from the working tree when git tracks none of it, so an acceptance command can read a planning doc.
 * A copy, not a link, so the command cannot change the real docs; a symlink is skipped, since it could point out of the folder.
 */
function copyDocs(root: string, copy: string): void {
  // lstat, not existsSync: a junction or symlink at docs or docs/cto_jev is not followed, so nothing outside the repo is copied.
  const realDir = (rel: string) => { try { return lstatSync(join(root, rel)).isDirectory(); } catch { return false; } };
  if (!realDir('docs') || !realDir(DOCS_DIR)) return;
  const walk = (rel: string) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) { mkdirSync(dirname(join(copy, r)), { recursive: true }); copyFileSync(join(root, r), join(copy, r)); }
    }
  };
  walk(DOCS_DIR);
}

/** Puts the working-tree version of each file on the copy; a file gone from the working tree is removed from the copy. */
function overlay(root: string, copy: string, files: string[]): void {
  for (const f of files) {
    const src = join(root, f);
    const dst = join(copy, f);
    if (!existsSync(src)) { rmSync(dst, { force: true }); continue; }
    if (statSync(src).isDirectory()) continue; // a submodule path: its content is not in the copy
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
}

/** Deletes the test files in the copy that keep() rejects. Links are skipped: they point outside the copy. */
function pruneTests(dir: string, rel: string, keep: (f: string) => boolean): void {
  for (const name of readdirSync(join(dir, rel))) {
    const r = rel ? `${rel}/${name}` : name;
    const p = join(dir, r);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) pruneTests(dir, r, keep);
    else if (TEST_FILE.test(r) && !keep(r)) unlinkSync(p);
  }
}

/** Deletes a copy folder. Links are unlinked first, so the recursive delete never walks into a link's target. */
function removeTree(dir: string): void {
  const links: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) links.push(p);
      else if (st.isDirectory()) walk(p);
    }
  };
  try { walk(dir); } catch { return; } // unreadable: a recursive delete could follow a link, so leave it
  let stuck = false;
  for (const l of links) {
    try { unlinkSync(l); } catch { try { rmdirSync(l); } catch { stuck = true; } }
  }
  // A link that could not be unlinked stays in place: a recursive delete would walk into its target.
  if (stuck) return;
  // Windows keeps a just-closed file locked for a moment (EBUSY): retry before giving up.
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* left for the next run */ }
}

/** Copies from earlier runs that died mid-way; a live run is far younger than an hour. */
function cleanOld(): void {
  const dir = tmpdir();
  let names: string[];
  try { names = readdirSync(dir).filter((n) => n.startsWith('cto-red-')); } catch { return; }
  for (const n of names) {
    const p = join(dir, n);
    try {
      const st = lstatSync(p);
      if (st.isDirectory() && Date.now() - st.mtimeMs > OLD_COPY_MS) removeTree(p);
    } catch { /* gone or in use */ }
  }
}

function gitBash(): string | undefined {
  const pf = process.env.ProgramFiles;
  const pf86 = process.env['ProgramFiles(x86)'];
  const local = process.env.LOCALAPPDATA;
  // git --exec-path is <Git>/mingw64/libexec/git-core, three levels below the install folder.
  let execPath: string | undefined;
  try { execPath = execFileSync(gitPath(), ['--exec-path'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* no git on PATH */ }
  const candidates = [
    pf && join(pf, 'Git', 'bin', 'bash.exe'),
    pf86 && join(pf86, 'Git', 'bin', 'bash.exe'),
    local && join(local, 'Programs', 'Git', 'bin', 'bash.exe'),
    execPath && join(execPath, '..', '..', '..', 'bin', 'bash.exe'),
  ];
  return candidates.find((c): c is string => !!c && existsSync(c));
}

/** Git Bash when it is installed (the acceptance commands are written for sh), else cmd.exe on Windows. */
function shellFor(cmd: string): { file: string; args: string[]; verbatim: boolean } {
  if (process.platform !== 'win32') return { file: '/bin/sh', args: ['-c', cmd], verbatim: false };
  const bash = gitBash();
  if (bash) return { file: bash, args: ['-c', cmd], verbatim: false };
  return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${cmd}"`], verbatim: true };
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
  else { try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ } }
}

/**
 * Exit code of the command, or 'timeout' once the deadline passes (the whole process tree is killed then), and the lines
 * to show: its last lines, plus the result lines that fell out of them. Output is kept only as a bounded window and a
 * bounded list of result lines, so a chatty suite cannot grow memory.
 */
function runAccept(cmd: string, cwd: string, deadline: number): Promise<{ exit: number | 'timeout'; lines: string[] }> {
  const sh = shellFor(cmd);
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const results: string[] = [];
    const addResult = (line: string) => {
      const l = line.replace(/\r$/, '');
      // Failures only: a passing line is not what the reader needs, and a suite of hundreds would fill the list with them.
      if (!FAILED.test(l)) return;
      results.push(l);
      if (results.length > RESULT_LINES) results.shift();
    };
    // One tail of whole lines for both pipes, in the order they end, so stderr and stdout keep their real order.
    const tailLines: string[] = [];
    const addLine = (line: string) => {
      const l = line.replace(/\r$/, '');
      addResult(l.slice(0, RESULT_CHARS));
      if (!l) return;
      tailLines.push(l);
      if (tailLines.length > TAIL_LINES) tailLines.shift();
    };
    // One reader per pipe, each holding its own unfinished line: a long line on one pipe must not cost the other pipe its
    // lines. A character split across two chunks is decoded whole, and a line is kept only up to LINE_CHARS.
    const reader = () => {
      const dec = new StringDecoder('utf8');
      let open = '';
      const feed = (text: string) => {
        const [first, ...rest] = text.split('\n');
        open = (open + first).slice(0, LINE_CHARS);
        for (const line of rest) { addLine(open); open = line.slice(0, LINE_CHARS); }
      };
      return {
        data: (chunk: Buffer) => feed(dec.write(chunk)),
        end: () => { feed(dec.end()); addLine(open); open = ''; },
      };
    };
    const stdout = reader();
    const stderr = reader();
    const finish = (exit: number | 'timeout') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      stdout.end();
      stderr.end();
      const tail = tailLines;
      const shown = new Set(tail.map((l) => l.slice(0, RESULT_CHARS)));
      resolve({ exit, lines: [...results.filter((r) => !shown.has(r)), ...tail] });
    };
    // A child test runner that inherits NODE_TEST_CONTEXT reports to the parent runner and exits 0 on failure.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(sh.file, sh.args, {
      cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: sh.verbatim,
      detached: process.platform !== 'win32', // its own process group, so kill(-pid) reaches the whole tree
    });
    child.stdout?.on('data', stdout.data);
    child.stderr?.on('data', stderr.data);
    timer = setTimeout(() => { killTree(child.pid); finish('timeout'); }, Math.max(0, deadline - Date.now()));
    child.on('error', () => finish(1));
    // 'exit' can fire before the pipes are drained; wait for 'close', but not for a grandchild that keeps them open.
    child.on('exit', (code) => {
      if (timer) clearTimeout(timer); // it exited: never report a timeout or kill a pid that may be reused
      child.on('close', () => finish(code ?? 1));
      setTimeout(() => finish(code ?? 1), 2000).unref();
    });
  });
}

async function proveIn(root: string, dir: string, task: Task, sha: string, changed: string[], related: string[], deadline: number, budget: number, lang: Lang): Promise<RedResult> {
  const accept = task.accept ?? '';
  const control = join(dir, 'control');
  const copy = join(dir, 'red');
  const index = join(dir, 'index');
  const hooks = join(dir, 'hooks');
  const tracked = git(root, ['ls-files', '-z']).split('\0');
  const modules = untrackedModules(root, tracked);
  mkdirSync(control);
  mkdirSync(copy);
  mkdirSync(hooks);
  checkout(root, index, control, sha, hooks);
  checkout(root, index, copy, sha, hooks);
  linkModules(root, control, modules);
  linkModules(root, copy, modules);
  overlay(root, control, changed);
  // Untracked docs are not in the checkouts: both copies get the working-tree folder, the same as the changed files.
  if (!tracked.some((f) => f.startsWith(DOCS_DIR + '/'))) { copyDocs(root, control); copyDocs(root, copy); }
  // Only the related tests and the files the acceptance command names survive, in both copies: an unrelated test that
  // fails on the old code would make the red run pass for the wrong reason, and in the control it would cost a whole suite.
  const keep = (f: string) => related.includes(f) || accept.includes(f);
  pruneTests(control, '', keep);
  pruneTests(copy, '', keep);
  overlay(root, copy, related);

  const id = task.id;
  const timedOut = (): RedResult => ({ code: 1, lines: [t(lang, 'red_timeout', { id, minutes: Math.round(budget / 60_000) })] });
  // Control first: if the new code fails, a red run proves nothing.
  const controlRun = await runAccept(accept, control, deadline);
  if (controlRun.exit === 'timeout') return timedOut();
  if (controlRun.exit !== 0) return { code: 1, lines: [t(lang, 'red_control_failed', { id, accept }), ...controlRun.lines] };
  const redRun = await runAccept(accept, copy, deadline);
  if (redRun.exit === 'timeout') return timedOut();
  if (redRun.exit === 0) return { code: 1, lines: [t(lang, 'red_not_red', { id, accept, files: related.join(', ') }), ...redRun.lines] };
  recordRed(root, `${task.feature}:${id}`);
  return { code: 0, lines: [t(lang, 'red_proven', { id })] };
}

/** `cto red <task id>`: the task's new test must fail on the old code (base) and pass on the new (working tree). */
export async function red(root: string, id: string | undefined, opts: RedOptions): Promise<RedResult> {
  const { lang } = opts;
  const budget = opts.budgetMs ?? BUDGET_MS;
  // Set before the git steps, so building the copies counts toward the budget too.
  const deadline = Date.now() + budget;
  const base = opts.base ?? 'HEAD';
  const say = (key: string, vars: Record<string, string | number> = {}) => t(lang, key, { id: id ?? '', ...vars });
  if (!id) return { code: 1, lines: [t(lang, 'red_usage')] };
  cleanOld();

  // The same id in two features would prove whichever feature comes first.
  const found = loadTasks(root).filter((x) => x.id === id);
  if (found.length > 1) return { code: 1, lines: [say('red_ambiguous')] };
  const task = found[0];
  if (!task) return { code: 1, lines: [say('red_no_task')] };
  if (!task.accept || isManualAccept(task.accept)) return { code: 1, lines: [say('red_no_accept')] };

  let sha: string;
  try { sha = git(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]).trim(); } catch {
    return { code: 1, lines: [say('red_copy_failed', { detail: t(lang, 'red_base_bad', { base }) })] };
  }

  const changed = changedFiles(root, sha);
  const tests = changed.filter((f) => TEST_FILE.test(f));
  const planned = readPlans(root).find((p) => p.feature === task.feature)?.paths ?? [];
  // A test deleted in the working tree has nothing to run: the copies would lose it and the run would fail for the wrong reason.
  const relatedAll = relatedTests(task, tests, planned);
  const deleted = relatedAll.filter((f) => !existsSync(join(root, f)));
  const related = relatedAll.filter((f) => !deleted.includes(f));
  if (!related.length) {
    const excluded = tests.filter((f) => !relatedAll.includes(f)).join(', ');
    return { code: 1, lines: [say('red_no_tests', { excluded, deleted: deleted.join(', ') })] };
  }

  const dir = mkdtempSync(join(tmpdir(), 'cto-red-'));
  let out: RedResult;
  try {
    out = await proveIn(root, dir, task, sha, changed, related, deadline, budget, lang).catch((e: unknown) => ({
      code: 1,
      lines: [say('red_copy_failed', { detail: (e as Error)?.message ?? String(e) })],
    }));
  } finally {
    if (opts.keep) rmSync(join(dir, 'index'), { force: true });
    else removeTree(dir);
  }
  return opts.keep ? { ...out, copy: dir, lines: [...out.lines, say('red_kept', { path: dir })] } : out;
}
