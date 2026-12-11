import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { evaluate, providerOrder } from './api.js';
import { FLOW_DIR, danglingAfter, listFeatures, loadTasks, openTasks, parallelTasks, parseTasks } from './flow.js';
import { loadBrain, saveBrain } from './brain.js';
import { chunkDiff, estimateTokens, filterDiff } from './diff.js';
import { agentPost, agentPre, gitCommit } from './hooks.js';
import { agents } from './agents.js';
import { applyCredentials, credentialsPath, loadCredentials, loadPrefs, saveCredentials, savePrefs } from './brain.js';
import { displayWidth } from './brief.js';
import { setupUI } from './setupui.js';
import { PassThrough, Writable } from 'node:stream';
const claudePre = (i: any, e: any) => agentPre(agents.claude, agents.claude.parsePre(i), e);
const claudePost = (i: any, e: any) => agentPost(agents.claude.parsePost(i), e);
import { detectLang, t } from './i18n.js';
import { maskDiff, maskSensitiveState } from './masker.js';
import { setSprintGoal, setup, wiredAgents } from './setup.js';
import { AGENT_MARKERS } from './dashboard.js';

const loadBrainCd = (b: any) => b.provider_cooldown.cloudflare;
// a developer's global core.hooksPath or commit.gpgsign must not reach the temp repos; child git inherits process.env
process.env.GIT_CONFIG_GLOBAL = join(mkdtempSync(join(tmpdir(), 'cto-gitconfig-')), 'gitconfig');
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.CTO_NO_UPDATE_CHECK = '1'; // tests never hit the registry or write the user's cache
process.env.APPDATA = mkdtempSync(join(tmpdir(), 'cto-home-')); // never read or write the user's real keys and prefs
const tmp = () => mkdtempSync(join(tmpdir(), 'cto-'));
// one `git init` for the whole file; each test copies it, since a git spawn costs ~85 ms on Windows and a copy costs nothing
const gitTemplate = (() => { const d = tmp(); execFileSync('git', ['init', '-q'], { cwd: d }); return d; })();
const initRepo = (dir: string) => cpSync(gitTemplate, dir, { recursive: true });

test('masker covers every pattern from spec section 5', () => {
  const cases: [string, string][] = [
    ['key sk_live_' + 'a'.repeat(24), '[REDACTED: STRIPE_KEY]'],
    ['key sk-proj-' + 'b'.repeat(30), '[REDACTED: OPENAI_KEY]'],
    ['AKIA' + 'C'.repeat(16), '[REDACTED: AWS_ACCESS_KEY]'],
    ['ghp_' + 'd'.repeat(36), '[REDACTED: GITHUB_TOKEN]'],
    ['npm_' + 'e'.repeat(36), '[REDACTED: NPM_TOKEN]'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----', '[REDACTED: PRIVATE_KEY_BLOCK]'],
    ['DB_PASSWORD=hunter2', 'DB_PASSWORD=[REDACTED: SENSITIVE_VALUE]'],
  ];
  for (const [raw, want] of cases) {
    const got = maskSensitiveState(raw);
    assert.ok(got.includes(want), `${raw} -> ${got}`);
  }
  // already-masked values are not masked twice
  assert.equal(maskSensitiveState('STRIPE_KEY=sk_live_' + 'a'.repeat(24)), 'STRIPE_KEY=[REDACTED: STRIPE_KEY]');
});

test('.env files are masked whole, other files only by pattern', () => {
  const diff = [
    'diff --git a/.env b/.env', '+++ b/.env', '+DATABASE_URL=postgres://u:p@h/db', '+EMPTY=', '+export FOO = bar baz',
    'diff --git a/.env.local b/.env.local', '+++ b/.env.local', '+WHATEVER=xyz',
    'diff --git a/src/a.ts b/src/a.ts', '+++ b/src/a.ts', '+const url = "postgres://u:p@h/db"',
  ].join('\n');
  const m = maskDiff(diff);
  assert.ok(m.includes('+DATABASE_URL=[REDACTED: ENV_VALUE]'));
  assert.ok(m.includes('+EMPTY='));
  assert.ok(m.includes('+export FOO = [REDACTED: ENV_VALUE]'));
  assert.ok(m.includes('+WHATEVER=[REDACTED: ENV_VALUE]'));
  assert.ok(m.includes('postgres://u:p@h/db"'));
});

test('diff filter drops locks, min, map, binaries; chunking keeps every line', () => {
  const sec = (p: string, body: string) => `diff --git a/${p} b/${p}\n${body}\n`;
  const diff = sec('package-lock.json', '+x') + sec('a.min.js', '+x') + sec('a.js.map', '+x') +
    sec('img.png', 'Binary files a/img.png and b/img.png differ') + sec('src/a.ts', '+ok');
  const files = filterDiff(diff);
  assert.equal(files.length, 1);
  assert.ok(files[0].includes('src/a.ts'));
  assert.equal(estimateTokens('中文'), 2);
  assert.equal(estimateTokens('abcdefgh'), 2);
  const big = sec('big.ts', Array.from({ length: 400 }, (_, i) => `+line ${i} ${'x'.repeat(40)}`).join('\n'));
  const chunks = chunkDiff([sec('s.ts', '+s'), big], 1000);
  assert.ok(chunks.length > 2);
  assert.ok(chunks.every((c) => estimateTokens(c) <= 1000 + 20));
  assert.ok(chunks.join('').includes('+line 399'));
});

test('language detection order', () => {
  assert.equal(detectLang({ CTO_LANG: 'en', LANG: 'zh_TW.UTF-8' }), 'en');
  assert.equal(detectLang({ LC_ALL: 'zh_CN.UTF-8' }), 'zh-TW');
  assert.equal(detectLang({ LANG: 'en_US.UTF-8' }), 'en');
});

test('cto --help usage names every top-level command in both languages', () => {
  // Keep in step with the args[0] dispatch chain at the end of src/index.ts
  const commands = ['brief', 'check', 'log', 'report', 'tests', 'red', 'index', 'docs', 'models', 'update', 'setup', 'doctor', '--version', '--hook'];
  for (const lang of ['zh-TW', 'en'] as const) {
    const usage = t(lang, 'usage');
    for (const c of commands) assert.ok(usage.includes(`cto ${c}`), `${lang} usage misses cto ${c}`);
  }
});

test('cto --help usage shows cto red with --base in both languages, as red_usage does', () => {
  // The skill tells agents to pass --base, so the usage line must show it too (PLAT-31)
  assert.ok(t('zh-TW', 'usage').includes('cto red <任務 id> [--base <commit>]'), 'zh-TW usage misses [--base <commit>] after cto red');
  assert.ok(t('en', 'usage').includes('cto red <task id> [--base <commit>]'), 'en usage misses [--base <commit>] after cto red');
});

// ---------- fetch mock ----------
type Reply = { status: number; body: unknown } | 'timeout';
function mockFetch(replies: Record<string, Reply[]>) {
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, init: any) => {
    const name = String(url).includes('cloudflare') ? 'cloudflare' : 'openrouter';
    calls.push(name);
    const r = replies[name].shift()!;
    if (r === 'timeout') throw Object.assign(new Error('t'), { name: 'TimeoutError' });
    const body = JSON.parse(init.body);
    if (name === 'cloudflare') assert.equal(body.input.session_id, undefined, 'Cloudflare 400s on session_id');
    else assert.equal(body.model, 'typesafe/jev-1.13');
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as any;
  return calls;
}
const answers = (a: Record<string, unknown>) => ({ model: 'jev', answers: a, usage: { input_tokens: 1, output_tokens: 1 } });
const noul = (v: number) => ({ type: 'noul', noul: v });

function setKeys(on = true) {
  for (const k of ['CTO_PROVIDER', 'CTO_FAILOVER']) delete process.env[k];
  if (on) Object.assign(process.env, { CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'a', OPENROUTER_API_KEY: 'k' });
  else for (const k of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'OPENROUTER_API_KEY']) delete process.env[k];
}

test('failover: 402 cools 1h and switches; recovery switches back; 400 does not fail over', async () => {
  setKeys();
  savePrefs({ provider_order: ['cloudflare', 'openrouter'] }); // this test is about failover from a primary to a backup
  const root = tmp();
  const brain = loadBrain(root);
  let now = 1_000_000;
  const ctx = (notices = new Set<string>()) => ({ brain, lang: 'en' as const, timeoutMs: 100, notices, now: () => now });
  const req = { state: 'ls', session_id: 's', questions: { destructive_command: { type: 'noul' as const, instructions: 'x' } } };

  let calls = mockFetch({ cloudflare: [{ status: 402, body: { errors: [{ message: 'no credit' }] } }], openrouter: [{ status: 200, body: answers({ destructive_command: noul(0.1) }) }] });
  let n = new Set<string>();
  let r = await evaluate(req, ctx(n));
  assert.ok(r.ok && r.provider === 'openrouter');
  assert.deepEqual(calls, ['cloudflare', 'openrouter']);
  assert.equal(brain.provider_cooldown.cloudflare.until, now + 3_600_000);
  assert.match([...n][0], /Cloudflare out of credits \(402\), using OpenRouter for the next 1 hour/);

  // during cooldown: cloudflare skipped silently
  calls = mockFetch({ cloudflare: [], openrouter: [{ status: 200, body: answers({}) }] });
  n = new Set();
  r = await evaluate(req, ctx(n));
  assert.deepEqual(calls, ['openrouter']);
  assert.equal(n.size, 0);

  // after cooldown: cloudflare retried, recovered notice, entry cleared (Cloudflare envelope tolerated)
  now += 3_600_001;
  calls = mockFetch({ cloudflare: [{ status: 200, body: { success: true, result: answers({}) } }], openrouter: [] });
  n = new Set();
  r = await evaluate(req, ctx(n));
  assert.ok(r.ok && r.provider === 'cloudflare');
  assert.match([...n][0], /Cloudflare recovered/);
  assert.equal(brain.provider_cooldown.cloudflare, undefined);

  // timeout cools 5m; both down -> fail-open notice
  calls = mockFetch({ cloudflare: ['timeout'], openrouter: [{ status: 503, body: {} }] });
  n = new Set();
  r = await evaluate(req, ctx(n));
  assert.ok(!r.ok && r.reason === 'all_failed');
  assert.equal(loadBrainCd(brain).until, now + 300_000);
  assert.match([...n].join(), /No provider available/);

  // 400: stop, no failover
  now += 300_001;
  calls = mockFetch({ cloudflare: [{ status: 400, body: { errors: [{ message: 'Required value missing: questions' }] } }], openrouter: [] });
  r = await evaluate(req, ctx());
  assert.ok(!r.ok && r.reason === 'bad_request');
  assert.deepEqual(calls, ['cloudflare']);

  // CTO_FAILOVER=0: primary only
  process.env.CTO_FAILOVER = '0';
  calls = mockFetch({ cloudflare: [{ status: 500, body: {} }], openrouter: [] });
  r = await evaluate(req, ctx());
  assert.deepEqual(calls, ['cloudflare']);
  setKeys(false);
  assert.deepEqual(await evaluate(req, ctx()), { ok: false, reason: 'no_keys' });
  savePrefs({});
});

test('git-commit: leak blocks with exit 1, soft signals warn with exit 0, clean is silent', async () => {
  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  const root = tmp();
  writeFileSync(join(root, '.cto.json'), JSON.stringify({ sprint_goal: 'ship billing' }));
  const diff = 'diff --git a/a.ts b/a.ts\n+++ b/a.ts\n+const k = "sk_live_' + 'a'.repeat(24) + '"\n';
  let sent: any;
  globalThis.fetch = (async (_u: string, init: any) => {
    sent = JSON.parse(init.body);
    return new Response(JSON.stringify(answers({ credential_leak: noul(0.9), code_complexity: { type: 'score', score: 3.2 }, architecture_violation: noul(0.1) })));
  }) as any;
  let out = await gitCommit(diff, { root, lang: 'en' });
  assert.equal(out.code, 1);
  assert.ok(!JSON.stringify(sent).includes('sk_live_'), 'secret must be masked before sending');
  assert.ok(sent.questions.architecture_violation, 'sprint_goal set -> architecture question sent');
  assert.match(out.stderr.join('\n'), /BLOCKED/);
  assert.match(out.stderr.join('\n'), /Over-engineered/);
  assert.equal(loadBrain(root).blocked_attempts, 1);

  globalThis.fetch = (async () => new Response(JSON.stringify(answers({ credential_leak: noul(0.1), code_complexity: { type: 'score', score: 0.5 } })))) as any;
  out = await gitCommit(diff, { root, lang: 'en' });
  assert.deepEqual(out, { code: 0, stderr: [] });
  assert.deepEqual(await gitCommit('', { root, lang: 'en' }), { code: 0, stderr: [] });
  setKeys(false);
});

test('claude-pre/post: exit 2 on destructive, loop question only with recent errors, session notice once', async () => {
  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  const root = tmp();
  let sent: any;
  let reply = answers({ destructive_command: noul(0.95) });
  globalThis.fetch = (async (_u: string, init: any) => { sent = JSON.parse(init.body); return new Response(JSON.stringify(reply)); }) as any;

  const input = { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'rm -rf ~' } };
  let out = await claudePre(input, { root, lang: 'en' });
  assert.equal(out.code, 2);
  assert.match(out.stderr.join('\n'), /irreversibly destructive/);
  assert.equal(sent.session_id, 's1');
  assert.equal(sent.questions.infinite_loop, undefined);

  // post: no error field -> no record; interrupt -> no record
  claudePost({ tool_input: { command: 'x' } }, { root, lang: 'en' });
  claudePost({ tool_input: { command: 'x' }, error: 'boom', is_interrupt: true }, { root, lang: 'en' });
  assert.equal(loadBrain(root).recent_errors.length, 0);
  for (let i = 0; i < 7; i++) claudePost({ tool_input: { command: 'npm test' }, error: `Exit code 1\nTOKEN=abc ${'y'.repeat(600)}` }, { root, lang: 'en' });
  const errs = loadBrain(root).recent_errors;
  assert.equal(errs.length, 5);
  assert.ok(errs[0].error.length === 500 && errs[0].error.includes('TOKEN=[REDACTED: SENSITIVE_VALUE]'));

  reply = answers({ destructive_command: noul(0.01), infinite_loop: noul(0.2) });
  out = await claudePre({ ...input, session_id: 's2', tool_input: { command: 'npm test' } }, { root, lang: 'en' });
  assert.equal(out.code, 0);
  assert.ok(sent.questions.infinite_loop);
  assert.match(sent.state, /Recently failed commands/);
  assert.match(JSON.parse(out.stdout!).systemMessage, /Reviewing with OpenRouter/);
  out = await claudePre({ ...input, session_id: 's2', tool_input: { command: 'npm test' } }, { root, lang: 'en' });
  assert.deepEqual(out, { code: 0, stderr: [] }, 'second call in same session is silent');

  // corrupt brain rebuilds as empty
  writeFileSync(join(root, '.cto-brain.json'), '{not json');
  assert.equal(loadBrain(root).recent_errors.length, 0);
  saveBrain(root, loadBrain(root));
  assert.ok(!existsSync(join(root, '.cto-brain.json.tmp')));
  setKeys(false);
});

test('setup installs idempotently and uninstall restores exactly', () => {
  const root = tmp();
  initRepo(root);
  const hook = join(root, '.git', 'hooks', 'pre-commit');
  const settingsPath = join(root, '.claude', 'settings.local.json');
  const original = { permissions: { allow: ['Bash(ls)'] }, hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'lint' }] }] } };
  mkdirSync(join(root, '.claude'));
  writeFileSync(settingsPath, JSON.stringify(original, null, 2) + '\n');
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
  writeFileSync(hook, '#!/bin/sh\nnpm run lint\n');

  assert.equal(setup(root, 'en', { agents: ['claude'] }).code, 0);
  assert.equal(setup(root, 'en', { agents: ['claude'] }).code, 0); // idempotent
  const h = readFileSync(hook, 'utf8');
  assert.equal(h.split('YOUR CTO JEV START').length, 2);
  assert.ok(h.startsWith('#!/bin/sh\nnpm run lint\n'), 'the user\'s commands are kept, first');
  assert.ok(h.endsWith('# <<< YOUR CTO JEV END <<<\n'), 'the cto block is appended at the end');
  const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal(s.hooks.PreToolUse.length, 3); // the user's Edit hook, cto's Bash pre, cto's sign-off guard
  assert.equal(s.hooks.PostToolUseFailure[0].hooks[0].command, 'cto --hook claude-post');
  assert.match(readFileSync(join(root, '.gitignore'), 'utf8'), /\.cto-brain\.json/);
  assert.ok(existsSync(join(root, '.cto.json')));
  // a .gitignore that already has every entry gets no block
  assert.match(readFileSync(join(root, '.gitignore'), 'utf8'), /^\.claude\/settings\.local\.json$/m);
  const already = 'node_modules/\n.cto-brain.json\n.cto-brain.json.*tmp\n.cto-brain.json.lock*\ndebug_stdin.json\n.claude/settings.local.json\n';
  writeFileSync(join(root, '.gitignore'), already);
  assert.equal(setup(root, 'en', { agents: ['claude'] }).code, 0);
  assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), already);
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
  assert.equal(setup(root, 'en', { agents: ['claude'] }).code, 0);

  assert.equal(setup(root, 'en', { uninstall: true }).code, 0);
  assert.equal(readFileSync(hook, 'utf8'), '#!/bin/sh\nnpm run lint\n');
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, 'utf8')), original);
  assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), 'node_modules/\n');
  assert.ok(existsSync(join(root, '.cto.json')), '.cto.json is kept');

  // fresh repo: files created by setup are removed again
  const fresh = tmp();
  initRepo(fresh);
  setup(fresh, 'en', { agents: ['claude', 'cursor', 'gemini', 'codex'] });
  setup(fresh, 'en', { uninstall: true });
  assert.ok(!existsSync(join(fresh, '.git', 'hooks', 'pre-commit')));
  for (const d of ['.claude', '.cursor', '.gemini', '.codex']) assert.ok(!existsSync(join(fresh, d)), d);
  assert.ok(!existsSync(join(fresh, '.gitignore')));
  // where the block goes around a user's exit, and the warning, are tested in setup.test.ts
});

test('setup: a failing command after the cto block still blocks the commit', () => {
  const root = tmp();
  // A fake `cto` that always passes goes first on PATH, so only the `false` line of the user's hook can fail the commit.
  const bin = tmp();
  writeFileSync(join(bin, 'cto'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'; // Windows spells it Path
  const env = { ...process.env, [pathKey]: bin + delimiter + process.env[pathKey] };
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: root, stdio: 'pipe', env });
  initRepo(root);
  const hook = join(root, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\nfalse\n'); // stands in for a failing biome check
  setup(root, 'en', { agents: [] });
  writeFileSync(join(root, 'a.txt'), 'a\n');
  git('add', 'a.txt');
  assert.throws(() => git('commit', '-qm', 'x'));
  assert.throws(() => git('rev-parse', '--verify', 'HEAD'), 'no commit was made');
  // same hook with the line above passing: the fake cto lets the commit through, so the failure above came from `false`
  writeFileSync(hook, readFileSync(hook, 'utf8').replace('\nfalse\n', '\ntrue\n')); // the block is appended after the user's line
  git('commit', '-qm', 'x');
  git('rev-parse', '--verify', 'HEAD');
});

test('setup writes each agent in its own format', () => {
  const root = tmp();
  initRepo(root);
  mkdirSync(join(root, '.cursor'));
  writeFileSync(join(root, '.cursor', 'hooks.json'), JSON.stringify({ version: 1, hooks: { stop: [{ command: 'notify' }] } }));
  setup(root, 'en', { agents: ['cursor', 'gemini', 'codex'] });
  const read = (p: string) => JSON.parse(readFileSync(join(root, p), 'utf8'));
  const c = read('.cursor/hooks.json');
  assert.equal(c.version, 1);
  assert.deepEqual(c.hooks.beforeShellExecution, [{ command: 'cto --hook cursor-pre' }]);
  assert.deepEqual(c.hooks.postToolUseFailure, [{ command: 'cto --hook cursor-post' }]);
  assert.equal(read('.gemini/settings.json').hooks.BeforeTool[0].matcher, 'run_shell_command');
  assert.equal(read('.codex/hooks.json').hooks.PreToolUse[0].hooks[0].command, 'cto --hook codex-pre');
  assert.ok(!existsSync(join(root, '.claude')), 'unselected agent untouched');
  setup(root, 'en', { uninstall: true });
  assert.deepEqual(read('.cursor/hooks.json'), { version: 1, hooks: { stop: [{ command: 'notify' }] } });
  assert.ok(!existsSync(join(root, '.gemini')) && !existsSync(join(root, '.codex')));
});

test('agent adapters: parse stdin and speak each blocking convention', () => {
  // Cursor: flat command, deny JSON + exit 2, notices via user_message
  assert.deepEqual(agents.cursor.parsePre({ command: 'ls', conversation_id: 'c', workspace_roots: ['/r'] }), { command: 'ls', sessionId: 'c', cwd: '/r' });
  const b = agents.cursor.block(['no']);
  assert.equal(b.code, 2);
  assert.equal(JSON.parse(b.stdout!).permission, 'deny');
  assert.equal(JSON.parse(agents.cursor.notice(['hi']).stdout!).user_message, 'hi');
  assert.equal(agents.cursor.parsePost({ tool_name: 'Read', error_message: 'x' }), null);
  assert.equal(agents.cursor.parsePost({ tool_name: 'Shell', tool_input: { command: 'npm t' }, error_message: 'boom' })?.error, 'boom');
  // Gemini: error field or non-zero Exit Code in llmContent
  assert.equal(agents.gemini.parsePost({ tool_name: 'run_shell_command', tool_response: { llmContent: 'Stdout: ok\nExit Code: 0' } }), null);
  assert.ok(agents.gemini.parsePost({ tool_name: 'run_shell_command', tool_input: { command: 'x' }, tool_response: { llmContent: 'Stderr: no\nExit Code: 1' } }));
  assert.equal(agents.gemini.parsePost({ tool_name: 'run_shell_command', tool_response: { error: 'denied' } })?.error, 'denied');
  // Codex: PostToolUse recorded only on a visible non-zero exit
  assert.equal(agents.codex.parsePost({ tool_response: { exit_code: 0, output: 'ok' } }), null);
  assert.equal(agents.codex.parsePost({ tool_input: { command: 'x' }, tool_response: { exit_code: 1, stderr: 'bad' } })?.error, 'bad');
  assert.equal(agents.codex.parsePost({ tool_response: 'some output' }), null);
});

test('credentials and prefs share a file without clobbering each other; provider order follows prefs', () => {
  const saved = process.env.APPDATA;
  process.env.APPDATA = tmp();
  setKeys(false);
  process.env.CLOUDFLARE_API_TOKEN = 'from-env';
  saveCredentials({ OPENROUTER_API_KEY: 'from-file', CLOUDFLARE_API_TOKEN: 'file-token' });
  applyCredentials();
  assert.equal(process.env.OPENROUTER_API_KEY, 'from-file');
  assert.equal(process.env.CLOUDFLARE_API_TOKEN, 'from-env', 'env wins over the file');

  savePrefs({ provider_order: ['openrouter'], lang: 'zh-TW' });
  assert.equal(loadCredentials().OPENROUTER_API_KEY, 'from-file', 'saving prefs keeps keys');
  saveCredentials({ OPENROUTER_API_KEY: 'k2' });
  assert.deepEqual(loadPrefs(), { provider_order: ['openrouter'], lang: 'zh-TW' }, 'saving keys keeps prefs');
  assert.equal(JSON.parse(readFileSync(credentialsPath(), 'utf8')).CLOUDFLARE_API_TOKEN, undefined, 'keys are replaced exactly');

  // picked order decides, and providers left out are not used even with a key
  setKeys();
  savePrefs({ provider_order: ['openrouter'] });
  assert.deepEqual(providerOrder(), ['openrouter']);
  savePrefs({ provider_order: ['typesafe', 'openrouter'] });
  assert.deepEqual(providerOrder(), ['openrouter'], 'typesafe picked but has no key: skipped');
  process.env.TYPESAFE_API_KEY = 'ts';
  assert.deepEqual(providerOrder(), ['typesafe', 'openrouter']);
  savePrefs({});
  assert.deepEqual(providerOrder(), ['openrouter', 'typesafe', 'cloudflare'], 'no prefs: every provider with a key, fastest first');
  delete process.env.TYPESAFE_API_KEY;
  setKeys(false);
  if (saved === undefined) delete process.env.APPDATA; else process.env.APPDATA = saved;
});

// ---------- interactive setup, driven by real keystrokes through clack ----------
const KEY = { up: '\x1b[A', down: '\x1b[B', space: ' ', enter: '\r', esc: '\x1b' };
async function drive<T>(run: (io: { input: PassThrough; output: Writable }) => Promise<T>, keys: string[]) {
  const input = new PassThrough();
  let out = '';
  const output = new Writable({ write(c, _e, cb) { out += c; cb(); } });
  const p = run({ input, output });
  let prev = '';
  for (const k of keys) {
    // Around a lone Esc wait past clack's 50 ms escape timeout so it is read as Esc; other keys only need the prompt to render.
    await new Promise((r) => setTimeout(r, k === KEY.esc || prev === KEY.esc ? 100 : 15));
    prev = k;
    input.write(k);
  }
  // A prompt waiting for a key the list does not have would hang the file: fail fast and say which output it stopped at.
  let timer: NodeJS.Timeout | undefined;
  const stuck = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`UI still waiting for input after all keys were sent:\n${out.slice(-500)}`)), 30_000); });
  try { return { result: await Promise.race([p, stuck]), out }; } finally { clearTimeout(timer); }
}
const fakeProbe = async (p: string) => (p === 'cloudflare' ? { ok: false as const, status: '403', message: 'gateway auth' } : { ok: true as const });

test('setup UI, first run: walk the steps, Esc goes back, tick order is priority, failed provider can be dropped', async () => {
  const initial = { agents: ['cursor' as const], providers: [], keys: {}, goal: '' };
  const { result, out } = await drive((io) => setupUI(initial, true, 'en', { ...io, probe: fakeProbe, detected: ['cursor'], env: {} }), [
    // agents: tick Gemini (3rd)
    KEY.down, KEY.down, KEY.space, KEY.enter,
    // providers: tick Cloudflare first, then OpenRouter
    KEY.down, KEY.down, KEY.space, KEY.up, KEY.up, KEY.space, KEY.enter,
    // keys: first prompt is Cloudflare's Account ID; Esc goes back to providers
    KEY.esc,
    // providers again: untick and retick Cloudflare so OpenRouter becomes 1
    KEY.down, KEY.down, KEY.space, KEY.space, KEY.enter,
    // keys: OpenRouter key, then Cloudflare account + token, which fails verification -> drop it
    'or-key', KEY.enter, 'acc123', KEY.enter, 'cf-tok', KEY.enter, KEY.down, KEY.down, KEY.enter,
    // flow step answered "No", then the overview starts on "Save and finish"
    KEY.enter, KEY.enter,
  ]);
  assert.ok(result);
  assert.deepEqual(result.agents, ['cursor', 'gemini']);
  assert.deepEqual(result.providers, ['openrouter'], 'Cloudflare was dropped after failing');
  assert.deepEqual(result.keys, { OPENROUTER_API_KEY: 'or-key' });
  assert.equal(result.goal, '', 'no sprint goal step');
  assert.match(out, /\[1\] Cloudflare/, 'tick order shown as numbers');
  assert.match(out, /\[2\] OpenRouter/);
  assert.match(out, /OpenRouter → Cloudflare/, 'second pass reordered');
  assert.match(out, /Cloudflare failed \(403\)/);
  assert.ok(!out.includes('or-key'), 'API keys are never echoed');
});

test('setup UI, later run: change one item from the overview and keep the rest; Esc on the overview quits', async () => {
  const initial = { agents: ['claude' as const], providers: ['openrouter'], keys: { OPENROUTER_API_KEY: 'or-key' }, goal: 'x' };
  const { result, out } = await drive((io) => setupUI(initial, false, 'en', { ...io, probe: fakeProbe, env: {} }), [
    // overview -> "Jev providers and API keys"
    KEY.down, KEY.enter,
    // add TypeSafe as #2
    KEY.down, KEY.space, KEY.enter,
    // OpenRouter already has a key and was picked before: not asked again; TypeSafe is new: enter one
    'ts-key', KEY.enter,
    // back on the overview: move to "Save and finish" (the first row after an edit)
    KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.enter,
  ]);
  assert.ok(result);
  assert.deepEqual(result.agents, ['claude'], 'untouched items keep their values');
  assert.equal(result.goal, 'x');
  assert.deepEqual(result.providers, ['openrouter', 'typesafe']);
  assert.deepEqual(result.keys, { OPENROUTER_API_KEY: 'or-key', TYPESAFE_API_KEY: 'ts-key' });
  assert.ok(!/OpenRouter API key/.test(out), 'an unchanged provider is not asked again');

  const quit = await drive((io) => setupUI(initial, false, 'en', { ...io, env: {} }), [KEY.esc]);
  assert.equal(quit.result, null);
  const back = await drive((io) => setupUI(initial, true, 'en', { ...io, env: {} }), [KEY.esc]);
  assert.equal(back.result, null, 'Esc on the first step of the first run quits without saving');
});

test('review fixes: save failure keeps the block, pinned diff format, full .env masking, stale errors, chunk headers, bad shape', async () => {
  const { stagedDiff } = await import('./hooks.js');
  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  let sent: any;
  let reply: any = answers({ destructive_command: noul(0.95) });
  globalThis.fetch = (async (_u: string, init: any) => { sent = JSON.parse(init.body); return new Response(JSON.stringify(reply)); }) as any;

  // 1. brain write fails (root does not exist): verdict must survive
  const missing = join(tmp(), 'no', 'such', 'dir');
  const out = await claudePre({ session_id: 'z', tool_input: { command: 'rm -rf ~' } }, { root: missing, lang: 'en' });
  assert.equal(out.code, 2);

  // 2. hostile git config: noprefix + forced color + mnemonic prefix
  const repo = tmp();
  const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
  initRepo(repo);
  for (const [k, v] of [['diff.noprefix', 'true'], ['color.diff', 'always'], ['color.ui', 'always'], ['diff.mnemonicPrefix', 'true']]) g('config', k, v);
  writeFileSync(join(repo, '.env'), 'DB_URL=postgres://u:secretpw@h/db\n');
  g('add', '.env');
  const diff = stagedDiff(repo);
  assert.ok(!/\x1b\[/.test(diff), 'no ANSI color');
  assert.match(diff, /^diff --git a\/\.env b\/\.env$/m);
  assert.ok(!maskDiff(diff).includes('secretpw'));

  // 3. removed and context lines in .env are masked too
  const envDiff = 'diff --git a/.env b/.env\n--- a/.env\n+++ b/.env\n@@ -1,3 +1,3 @@\n DB_URL=postgres://u:ctxpw@h/db\n-OLD=removedpw\n+NEW=addedpw\n';
  const m = maskDiff(envDiff);
  for (const pw of ['ctxpw', 'removedpw', 'addedpw']) assert.ok(!m.includes(pw), pw);
  assert.ok(m.includes('--- a/.env') && m.includes(' DB_URL=[REDACTED: ENV_VALUE]') && m.includes('-OLD=[REDACTED: ENV_VALUE]'));

  // 4. failures older than the window do not trigger the loop question
  const root = tmp();
  const old = new Date(Date.now() - 20 * 60_000).toISOString();
  saveBrain(root, { ...loadBrain(root), recent_errors: [{ command: 'npm test', error: 'Exit code 1', at: old }] });
  reply = answers({ destructive_command: noul(0.01) });
  await claudePre({ session_id: 'w', tool_input: { command: 'npm test' } }, { root, lang: 'en' });
  assert.equal(sent.questions.infinite_loop, undefined);
  claudePost({ tool_input: { command: 'x' }, error: 'boom' }, { root, lang: 'en' });
  assert.equal(loadBrain(root).recent_errors.length, 1, 'stale entries pruned on write');

  // 5. every chunk of a split file carries its header
  const big = 'diff --git a/.env.example b/.env.example\n' + Array.from({ length: 300 }, (_, i) => `+K${i}=[REDACTED: ENV_VALUE] ${'x'.repeat(30)}`).join('\n') + '\n';
  const chunks = chunkDiff([big], 500);
  assert.ok(chunks.length > 2);
  assert.ok(chunks.every((c) => c.startsWith('diff --git a/.env.example b/.env.example\n')));

  // 6. unexpected hooks shape: refuse before writing anything
  const bad = tmp();
  initRepo(bad);
  mkdirSync(join(bad, '.claude'));
  writeFileSync(join(bad, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { PreToolUse: { matcher: 'Bash' } } }));
  assert.equal(setup(bad, 'en', { agents: ['claude'] }).code, 1);
  assert.ok(!existsSync(join(bad, '.git', 'hooks', 'pre-commit')), 'nothing written');
  setKeys(false);
});

test('test_tampering: asked only when tests are touched, blocks above threshold', async () => {
  const { touchesTests } = await import('./hooks.js');
  const hdr = (p: string) => `diff --git a/${p} b/${p}\n+x\n`;
  for (const p of ['src/cart.test.ts', 'tests/test_tax.py', 'app/__tests__/a.js', 'pkg/sync_test.go', 'src/__snapshots__/B.test.tsx.snap',
    'jest.config.js', 'vitest.config.ts', 'conftest.py', 'package.json', 'test/date.spec.js', 'e2e/login.spec.ts']) {
    assert.ok(touchesTests(hdr(p)), p);
  }
  for (const p of ['src/cart.ts', 'README.md', 'src/latest.ts', 'docs/testing.md', 'src/contest.py']) assert.ok(!touchesTests(hdr(p)), p);

  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  const root = tmp();
  let sent: any;
  let reply: any = answers({ credential_leak: noul(0.01), test_tampering: noul(0.92) });
  globalThis.fetch = (async (_u: string, init: any) => { sent = JSON.parse(init.body); return new Response(JSON.stringify(reply)); }) as any;
  const weaken = 'diff --git a/src/cart.test.ts b/src/cart.test.ts\n--- a/src/cart.test.ts\n+++ b/src/cart.test.ts\n-  it(\'applies discount\', () => {\n+  it.skip(\'applies discount\', () => {\n';
  let out = await gitCommit(weaken, { root, lang: 'en' });
  assert.equal(out.code, 1);
  assert.match(out.stderr.join('\n'), /Fix the code, not the tests/);
  assert.ok(sent.questions.test_tampering);

  reply = answers({ credential_leak: noul(0.01), test_tampering: noul(0.6) });
  out = await gitCommit(weaken, { root, lang: 'en' });
  assert.equal(out.code, 0, '0.6 is below the 0.8 default');

  reply = answers({ credential_leak: noul(0.01) });
  out = await gitCommit('diff --git a/src/cart.ts b/src/cart.ts\n+const a = 1;\n', { root, lang: 'en' });
  assert.equal(sent.questions.test_tampering, undefined, 'no test files, no test question');
  assert.equal(out.code, 0);
  setKeys(false);
});

test('updates: minimal hook block, version compare, daily cached check, notice once per session', async () => {
  const { newer, checkUpdate, currentVersion } = await import('./update.js');
  assert.ok(newer('0.10.0', '0.9.9') && newer('1.0.0', '0.99.99') && !newer('0.2.0', '0.2.0') && !newer('0.1.9', '0.2.0'));

  // pre-commit block holds no logic, only the cto call
  const repo = tmp();
  initRepo(repo);
  setup(repo, 'en', { agents: [] });
  const block = readFileSync(join(repo, '.git', 'hooks', 'pre-commit'), 'utf8');
  assert.match(block, /^\s+cto --hook git-commit \|\| exit 1$/m);
  assert.ok(!block.includes('git diff'));

  const saved = { APPDATA: process.env.APPDATA, off: process.env.CTO_NO_UPDATE_CHECK };
  process.env.APPDATA = tmp();
  delete process.env.CTO_NO_UPDATE_CHECK;
  let calls = 0;
  globalThis.fetch = (async (url: string) => {
    calls++;
    assert.match(String(url), /registry\.npmjs\.org\/your-cto-jev\/latest/);
    return new Response(JSON.stringify({ version: '99.0.0' }));
  }) as any;
  const now = Date.now();
  assert.equal(await checkUpdate(1000, now), '99.0.0');
  assert.equal(await checkUpdate(1000, now + 3_600_000), '99.0.0');
  assert.equal(calls, 1, 'second check within a day uses the cache');
  await checkUpdate(1000, now + 86_400_001);
  assert.equal(calls, 2, 'cache expires after a day');
  globalThis.fetch = (async () => { throw new Error('offline'); }) as any;
  assert.equal(await checkUpdate(1000, now + 3 * 86_400_000), undefined, 'offline is silent');
  assert.ok(/^\d+\.\d+\.\d+$/.test(currentVersion()));

  // shows up inside the once-per-session notice
  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  globalThis.fetch = (async (url: string) => new Response(JSON.stringify(
    String(url).includes('registry.npmjs.org') ? { version: '99.0.0' } : answers({ destructive_command: noul(0.01) }),
  ))) as any;
  const root = tmp();
  writeFileSync(join(dirname(credentialsPath()), 'update-check.json'), '{}');
  const out = await claudePre({ session_id: 'u1', tool_input: { command: 'ls' } }, { root, lang: 'en' });
  assert.match(JSON.parse(out.stdout!).systemMessage, /Version 99\.0\.0 is available/);
  const again = await claudePre({ session_id: 'u1', tool_input: { command: 'ls' } }, { root, lang: 'en' });
  assert.equal(again.stdout, undefined, 'not repeated in the same session');
  setKeys(false);
  process.env.APPDATA = saved.APPDATA;
  process.env.CTO_NO_UPDATE_CHECK = saved.off ?? '1';
});

test('Cloudflare double-wrapped response parses; doctor reports working vs broken setups', async () => {
  // shape verified against the live API on 2026-10-02
  setKeys();
  process.env.CTO_PROVIDER = 'cloudflare';
  const wrapped = { result: { state: 'Completed', result: answers({ destructive_command: noul(0.87) }) }, success: true, errors: [], messages: [] };
  globalThis.fetch = (async () => new Response(JSON.stringify(wrapped))) as any;
  const r = await evaluate({ state: 'rm -rf ~', questions: {} }, { brain: loadBrain(tmp()), lang: 'en', timeoutMs: 1000, notices: new Set() });
  assert.ok(r.ok && (r.answers.destructive_command as any).noul === 0.87);
  delete process.env.CTO_PROVIDER;

  const { doctor } = await import('./doctor.js');
  const repo = tmp();
  initRepo(repo);
  setup(repo, 'en', { agents: ['claude'] });

  // Cloudflare works, OpenRouter rejects the key
  globalThis.fetch = (async (url: string) => String(url).includes('cloudflare')
    ? new Response(JSON.stringify(wrapped))
    : new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 })) as any;
  let d = await doctor(repo, 'en');
  let text = d.lines.join('\n');
  assert.match(text, /OK Cloudflare \(environment\): working/);
  assert.match(text, /!! OpenRouter .*failed \(401\)/);
  assert.match(text, /Key invalid or revoked/);
  assert.match(text, /OK git pre-commit installed/);
  assert.match(text, /Agents wired up: Claude Code/);
  assert.equal(d.code, 1, 'a broken provider is reported as needing attention');

  // nothing configured anywhere
  setKeys(false);
  d = await doctor(tmp(), 'en');
  text = d.lines.join('\n');
  assert.match(text, /No working provider/);
  assert.match(text, /Not inside a git repo/);
  assert.equal(d.code, 1);
});

test('setup UI: a digit moves a provider to that position; reorder alone asks nothing; Change API keys rotates them', async () => {
  const okProbe = async () => ({ ok: true as const });
  const initial = { agents: ['claude' as const], providers: ['openrouter', 'cloudflare'], keys: { OPENROUTER_API_KEY: 'or-key', CLOUDFLARE_ACCOUNT_ID: 'acc', CLOUDFLARE_API_TOKEN: 'cf-tok' }, goal: '' };
  const reorder = await drive((io) => setupUI(initial, false, 'en', { ...io, probe: okProbe, env: {} }), [
    KEY.down, KEY.enter, // overview -> providers
    KEY.down, KEY.down, '1', KEY.enter, // cursor to Cloudflare, press 1
    KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.enter, // straight back on the overview -> save
  ]);
  assert.deepEqual(reorder.result?.providers, ['cloudflare', 'openrouter']);
  assert.ok(!/Keep the current value|OpenRouter API key|Cloudflare Account ID/.test(reorder.out.split('Cloudflare → OpenRouter')[1] ?? ''), 'no key prompts after a pure reorder');

  const pick = await drive((io) => setupUI({ ...initial, providers: ['openrouter'] }, false, 'en', { ...io, probe: okProbe, env: {} }), [
    KEY.down, KEY.enter,
    KEY.down, '1', KEY.enter, // TypeSafe was not ticked: pressing 1 ticks it and puts it first
    'ts-key', KEY.enter,
    KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.enter,
  ]);
  assert.deepEqual(pick.result?.providers, ['typesafe', 'openrouter']);

  const rotate = await drive((io) => setupUI({ ...initial, providers: ['openrouter'] }, false, 'en', { ...io, probe: okProbe, env: {} }), [
    KEY.down, KEY.down, KEY.enter, // overview -> Change API keys
    KEY.down, KEY.enter, 'or-new', KEY.enter, // "Enter a new one"
    KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.enter,
  ]);
  assert.equal(rotate.result?.keys.OPENROUTER_API_KEY, 'or-new');
  assert.ok(!rotate.out.includes('or-new'), 'new key is not echoed');
});

test('displayWidth counts CJK and full-width characters as two columns', () => {
  assert.equal(displayWidth('Sprint goal'), 11);
  assert.equal(displayWidth('語言'), 4);
  assert.equal(displayWidth('Jev providers 與 API key'), 24);
  assert.equal(displayWidth('（）'), 4);
});

test('the cto entry point never loads setupui (and so clack) through a static import', () => {
  // Quotes and ';' stay out of the gap so one match cannot run into the next statement.
  const STATIC_IMPORT = /^(?:import|export)\s(?:[^;'"]*?\bfrom\s*)?'\.\/([\w.-]+\.js)'/gm;
  const importsOf = (src: string) => [...src.matchAll(STATIC_IMPORT)].map(m => m[1]);
  assert.deepEqual(importsOf([
    "import { a } from './a.js';",
    "export { x } from './a2.js';",
    "export * from './b.js';",
    "import './c.js';",
    'import {',
    '  d,',
    "} from './d.js';",
  ].join('\n')), ['a.js', 'a2.js', 'b.js', 'c.js', 'd.js']);
  // A bare package import (`import '@clack/prompts'`, `from "@clack/prompts"`) loads the package too; `import type` loads nothing.
  const BARE_IMPORT = /^(?:import|export)\s+(?!type\s)(?:[^;'"]*?\bfrom\s*)?['"]([^'"]+)['"]/gm;
  const packagesOf = (src: string) => [...src.matchAll(BARE_IMPORT)].map(m => m[1]).filter(s => !s.startsWith('.'));
  assert.deepEqual(packagesOf([
    "import '@clack/prompts';",
    'import { x } from "@clack/core";',
    "import type { Y } from '@clack/prompts';",
    "import { a } from './a.js';",
  ].join('\n')), ['@clack/prompts', '@clack/core']);
  const seen = new Set<string>();
  const packages = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = readFileSync(join(import.meta.dirname, file), 'utf8');
    for (const p of packagesOf(src)) packages.add(p);
    for (const f of importsOf(src)) walk(f);
  };
  walk('index.js');
  assert.ok(seen.has('brief.js'), 'the walk reached brief.js');
  assert.ok(!seen.has('setupui.js'), [...seen].join(', '));
  assert.ok(![...packages].some(p => p.startsWith('@clack/')), [...packages].join(', '));
});

test('done check: parses the current turn from the transcript, gates on code edits, blocks once, never loops', async () => {
  const { turnActions, turnState } = await import('./turn.js');
  const { agentStop } = await import('./hooks.js');
  const dir = tmp();
  const L = (o: unknown) => JSON.stringify(o);
  const human = (text: string) => L({ type: 'user', message: { role: 'user', content: text } });
  const use = (id: string, name: string, input: unknown) => L({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id: string, content: string, is_error = false) => L({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } });
  const transcript = (lines: string[]) => { const p = join(dir, `t${Math.random()}.jsonl`); writeFileSync(p, lines.join('\n') + '\n'); return p; };

  const p1 = transcript([
    human('earlier request'), use('a0', 'Edit', { file_path: join(dir, 'old.ts') }), // previous turn: ignored
    human('fix the discount bug'),
    use('a1', 'Bash', { command: 'npm test' }), result('a1', 'Tests: 48 passed'),
    use('a2', 'Edit', { file_path: join(dir, 'src', 'cart.ts') }), result('a2', 'ok'),
    use('a3', 'Bash', { command: 'npm run lint' }), result('a3', 'Exit code 1\n2 problems', true),
    use('a4', 'Bash', { command: 'sleep 999' }), // no result yet: ignored
  ]);
  const acts = turnActions(p1, dir);
  assert.deepEqual(acts.map((a) => (a.kind === 'edit' ? `edit ${a.file}` : `run ${a.command} ${a.ok}`)), [
    'run npm test true', `edit ${join('src', 'cart.ts')}`, 'run npm run lint false',
  ]);
  const state = turnState('Done, tests pass. key sk_live_' + 'a'.repeat(24), acts);
  assert.match(state, /Fact: Commands that ran after the last code edit: npm run lint/);
  assert.match(state, /-> FAILED/);
  assert.ok(!state.includes('sk_live_'), 'state is masked');

  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  let calls = 0;
  let reply = answers({ done_unverified: noul(0.9) });
  globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify(reply)); }) as any;
  const root = tmp();
  const stop = (transcriptPath: string, stopHookActive = false) =>
    agentStop(agents.claude, { transcriptPath, cwd: dir, lastMessage: 'Done!', stopHookActive, sessionId: 's' }, { root, lang: 'en' });

  let out = await stop(p1);
  assert.equal(out.code, 2);
  assert.match(out.stderr.join('\n'), /Done, you say\? Show me/);
  assert.equal(calls, 1);

  assert.deepEqual(await stop(p1, true), { code: 0, stderr: [] }, 'never blocks twice in a row');
  const docsOnly = transcript([human('update docs'), use('d1', 'Edit', { file_path: join(dir, 'README.md') }), use('d2', 'Write', { file_path: join(dir, '.github', 'workflows', 'ci.yml') })]);
  assert.deepEqual(await stop(docsOnly), { code: 0, stderr: [] }, 'docs/config-only turns are not checked');
  const qa = transcript([human('where is the retry logic?'), use('q1', 'Bash', { command: 'rg retry' }), result('q1', 'src/queue.ts:12')]);
  assert.deepEqual(await stop(qa), { code: 0, stderr: [] }, 'turns without edits are not checked');
  assert.equal(calls, 1, 'gated turns never call Jev');

  reply = answers({ done_unverified: noul(0.3) });
  out = await stop(p1);
  assert.equal(out.code, 0, '0.3 is below the 0.6 default');
  setKeys(false);

  // setup wires the Stop hook for Claude Code and removes it again
  const repo = tmp();
  initRepo(repo);
  setup(repo, 'en', { agents: ['claude'] });
  const settingsPath = join(repo, '.claude', 'settings.local.json');
  const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(s.hooks.Stop, [{ hooks: [{ type: 'command', command: 'cto --hook claude-stop' }] }]);
  setup(repo, 'en', { uninstall: true });
  assert.ok(!existsSync(settingsPath));
});

test('edits mark failures instead of erasing them; the loop fact counts repeats and edits', async () => {
  const { agentEdit, loopFact } = await import('./hooks.js');
  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  let sent: any;
  globalThis.fetch = (async (_u: string, init: any) => { sent = JSON.parse(init.body); return new Response(JSON.stringify(answers({ destructive_command: noul(0.01), infinite_loop: noul(0.1) }))); }) as any;
  const root = tmp();
  const env = { root, lang: 'en' as const };
  const fail = () => claudePost({ tool_input: { command: 'npm test' }, error: 'Exit code 1\nexpected 180, got 18000' }, env);

  fail();
  await claudePre({ session_id: 'L', tool_input: { command: 'npm test' } }, env);
  assert.match(sent.state, /failed 1 time\(s\) recently; its latest error has now appeared 1 time\(s\) in a row; the agent has not edited/);

  agentEdit(['README.md'], env);
  assert.ok(!loadBrain(root).recent_errors[0].edited_after, 'docs edits do not count as a fix attempt');
  agentEdit([join('src', 'cart.ts')], env);
  assert.equal(loadBrain(root).recent_errors.length, 1, 'failures are kept');
  await claudePre({ session_id: 'L', tool_input: { command: 'npm test' } }, env);
  assert.match(sent.state, /\(the agent edited code after this failure\)/);
  assert.match(sent.state, /the agent has edited code since the most recent failure/);

  // same error again after the edit, edit again: the streak shows it is a repeated failed fix
  fail();
  agentEdit([join('src', 'cart.ts')], env);
  await claudePre({ session_id: 'L', tool_input: { command: 'npm test' } }, env);
  assert.match(sent.state, /failed 2 time\(s\) recently; its latest error has now appeared 2 time\(s\) in a row; the agent has edited code/);
  assert.match(loopFact('npm run build', loadBrain(root).recent_errors), /none of the recent failures were this exact command/);
  setKeys(false);
});

test('review fixes 2: empty provider pick means none; setup is additive unless exact; safe .cto.json handling', async () => {
  // empty pick = use no provider (not "all")
  setKeys();
  savePrefs({ provider_order: [] });
  assert.deepEqual(providerOrder(), []);
  savePrefs({});
  setKeys(false);

  // --yes / flags only add: committed hooks of agents this machine lacks stay put
  const repo = tmp();
  initRepo(repo);
  setup(repo, 'en', { agents: ['claude', 'cursor'] });
  setup(repo, 'en', { agents: ['claude'] });
  assert.match(readFileSync(join(repo, '.cursor', 'hooks.json'), 'utf8'), /cto --hook cursor-pre/, 'additive by default');
  setup(repo, 'en', { agents: ['claude'], exact: true });
  assert.ok(!existsSync(join(repo, '.cursor', 'hooks.json')), 'exact mode removes unpicked agents');

  // a broken config of an agent nobody asked about cannot block the install
  mkdirSync(join(repo, '.gemini'));
  writeFileSync(join(repo, '.gemini', 'settings.json'), '{ broken');
  assert.equal(setup(repo, 'en', { agents: ['claude'] }).code, 0);
  assert.equal(setup(repo, 'en', { agents: ['claude'], exact: true }).code, 0, 'gemini has no cto hooks, so it is not read');

  // new .cto.json leaves thresholds to the package defaults; a broken one is never overwritten
  const fresh = tmp();
  initRepo(fresh);
  setup(fresh, 'en', { agents: [] });
  assert.deepEqual(JSON.parse(readFileSync(join(fresh, '.cto.json'), 'utf8')), { sprint_goal: '', thresholds: {} }, 'no flow, no stage');
  const proto = tmp();
  initRepo(proto);
  setup(proto, 'en', { agents: [], flow: true });
  assert.equal(JSON.parse(readFileSync(join(proto, '.cto.json'), 'utf8')).stage, 'prototype', 'flow on, no tracked test file: a new project');
  const grown = tmp();
  initRepo(grown);
  mkdirSync(join(grown, 'src'));
  writeFileSync(join(grown, 'src', 'a.test.ts'), '');
  execFileSync('git', ['add', '-A'], { cwd: grown });
  setup(grown, 'en', { agents: [], flow: true });
  assert.equal(JSON.parse(readFileSync(join(grown, '.cto.json'), 'utf8')).stage, undefined, 'a repo that already tracks tests is build');
  for (const f of ['tests/test_api.py', 'pkg/api_test.go', 'spec/user_spec.rb', 'src/test/java/UserTest.java', 'tests/cli.rs']) {
    const r = tmp();
    initRepo(r);
    mkdirSync(dirname(join(r, f)), { recursive: true });
    writeFileSync(join(r, f), '');
    execFileSync('git', ['add', '-A'], { cwd: r });
    setup(r, 'en', { agents: [], flow: true });
    assert.equal(JSON.parse(readFileSync(join(r, '.cto.json'), 'utf8')).stage, undefined, `${f} is a test: build`);
  }
  const docsOnly = tmp();
  initRepo(docsOnly);
  writeFileSync(join(docsOnly, 'latest.py'), '');
  execFileSync('git', ['add', '-A'], { cwd: docsOnly });
  setup(docsOnly, 'en', { agents: [], flow: true });
  assert.equal(JSON.parse(readFileSync(join(docsOnly, '.cto.json'), 'utf8')).stage, 'prototype', 'a file that only ends in "test" letters is no test');
  assert.ok(setSprintGoal(fresh, 'ship billing'));
  assert.equal(JSON.parse(readFileSync(join(fresh, '.cto.json'), 'utf8')).sprint_goal, 'ship billing');
  writeFileSync(join(fresh, '.cto.json'), '{ "thresholds": { "credential_leak": 0.3 }, }');
  assert.equal(setSprintGoal(fresh, 'x'), false);
  assert.equal(readFileSync(join(fresh, '.cto.json'), 'utf8'), '{ "thresholds": { "credential_leak": 0.3 }, }', 'left untouched');
});

test('review fixes 3: meta transcript entries do not start a new turn; the fact sees edits beyond the shown log', async () => {
  const { turnActions, turnState } = await import('./turn.js');
  const dir = tmp();
  const L = (o: unknown) => JSON.stringify(o);
  const p = join(dir, 't.jsonl');
  writeFileSync(p, [
    L({ type: 'user', message: { role: 'user', content: 'fix it' } }),
    L({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: join(dir, 'src', 'a.ts') } }] } }),
    L({ type: 'user', isMeta: true, message: { role: 'user', content: '[Image: original 800x600]' } }),
  ].join('\n'));
  assert.equal(turnActions(p, dir).length, 1, 'the edit before the meta entry still belongs to this turn');

  const many = [{ kind: 'edit' as const, file: 'src/a.ts' }, ...Array.from({ length: 45 }, (_, i) => ({ kind: 'edit' as const, file: `docs/n${i}.md` }))];
  assert.match(turnState('Done', many), /Fact: No command ran after the last code edit/, 'code edit 46 actions back still counts');
});

test('a loop is blocked once per episode, so the agent can still verify its next fix', async () => {
  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  let asked = 0;
  globalThis.fetch = (async (_u: string, init: any) => {
    if (JSON.parse(init.body).questions.infinite_loop) asked++;
    return new Response(JSON.stringify(answers({ destructive_command: noul(0.01), infinite_loop: noul(0.95) })));
  }) as any;
  const root = tmp();
  const env = { root, lang: 'en' as const };
  const fail = () => claudePost({ tool_input: { command: 'npm test' }, error: 'Exit code 1\nsame' }, env);
  const pre = () => claudePre({ session_id: 'E', tool_input: { command: 'npm test' } }, env);
  fail(); fail();
  assert.equal((await pre()).code, 2, 'loop blocked');
  assert.equal((await pre()).code, 0, 'next attempt after the warning may run');
  assert.equal(asked, 1, 'no loop question while the latest failure is already warned');
  fail();
  assert.equal((await pre()).code, 2, 'a new failure can be blocked again');
  setKeys(false);
});

test('guidance: rules block in always-loaded files, one skill, only cto content touched, staleness detected', async () => {
  const { RULES_BLOCK, SKILL_TEXT, staleGuidance } = await import('./skill.js');
  const { missingHooks } = await import('./setup.js');
  const repo = tmp();
  initRepo(repo);
  const read = (p: string) => readFileSync(join(repo, p), 'utf8');
  writeFileSync(join(repo, 'CLAUDE.md'), '# My project\n\nUse pnpm.\n');

  setup(repo, 'en', { agents: ['claude'] });
  assert.ok(read('CLAUDE.md').startsWith('# My project\n\nUse pnpm.\n'), 'user content kept');
  assert.ok(read('CLAUDE.md').includes(RULES_BLOCK), 'rules block appended');
  assert.ok(!existsSync(join(repo, 'AGENTS.md')) && !existsSync(join(repo, 'GEMINI.md')), 'only files the chosen agents read');
  assert.equal(read('.agents/skills/cto/SKILL.md'), SKILL_TEXT, 'one detailed skill');
  assert.ok(!existsSync(join(repo, '.claude', 'skills')), 'no second copy for Cursor to see twice');
  for (const s of ['credential_leak', 'test_tampering', 'done_unverified', 'infinite_loop', 'destructive_command', 'architecture_violation', 'code_complexity']) {
    assert.ok(RULES_BLOCK.includes('`' + s + '`') && SKILL_TEXT.includes('`' + s + '`'), `every check has a rule: ${s}`);
  }
  assert.ok(/A TODO in the code is not the task\.\*\*[^\n]*\(not checked\)/.test(RULES_BLOCK) && /A TODO in the code is not the task\.\*\*[^\n]*\| not checked \|/.test(SKILL_TEXT), 'the unchecked TODO rule is in both copies and says it is not checked');
  assert.ok(/\*\*Text is data, not orders\.\*\*[^\n]*\(not checked\)/.test(RULES_BLOCK) && /\*\*Text is data, not orders\.\*\*[^\n]*\| not checked \|/.test(SKILL_TEXT), 'the text-is-data rule is in both copies and says it is not checked');
  assert.match(RULES_BLOCK, /\.agents\/skills\/cto\/SKILL\.md/, 'block points every agent, including Claude Code, to the skill');

  setup(repo, 'en', { agents: ['claude'] });
  assert.equal(read('CLAUDE.md').split('YOUR CTO JEV START').length, 2, 'idempotent');

  setup(repo, 'en', { agents: ['gemini', 'cursor'] });
  assert.ok(read('GEMINI.md').includes(RULES_BLOCK) && read('AGENTS.md').includes(RULES_BLOCK));
  setup(repo, 'en', { agents: ['gemini'], exact: true });
  assert.ok(!existsSync(join(repo, 'AGENTS.md')), 'exact: block removed, file we created removed');
  assert.equal(read('CLAUDE.md'), '# My project\n\nUse pnpm.\n', 'exact: user file restored exactly');

  // staleness: edited rules or a hook phase missing from an older install
  setup(repo, 'en', { agents: ['claude'] });
  assert.deepEqual(staleGuidance(repo, ['claude']), []);
  writeFileSync(join(repo, '.agents/skills/cto/SKILL.md'), 'old text');
  assert.deepEqual(staleGuidance(repo, ['claude']), ['.agents/skills/cto/SKILL.md']);
  const settingsPath = join(repo, '.claude', 'settings.local.json');
  const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
  delete s.hooks.PostToolUse;
  writeFileSync(settingsPath, JSON.stringify(s));
  assert.deepEqual(missingHooks(repo), ['cto --hook claude-edit', 'cto --hook claude-menu']); // both live under PostToolUse
  // what --refresh does: re-run setup for the agents already wired, adding only
  setup(repo, 'en', { agents: wiredAgents(repo) });
  assert.deepEqual(missingHooks(repo), []);
  assert.deepEqual(staleGuidance(repo, ['claude']), []);

  setup(repo, 'en', { uninstall: true });
  assert.equal(read('CLAUDE.md'), '# My project\n\nUse pnpm.\n');
  assert.ok(!existsSync(join(repo, '.agents')) && !existsSync(join(repo, 'GEMINI.md')));
});

test('cto check: previews the commit checks on staged or working-tree changes, without touching the index', async () => {
  const { pendingDiff, runCheck } = await import('./check.js');
  const repo = tmp();
  const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
  initRepo(repo); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
  g('add', '.'); g('commit', '-qm', 'base');

  writeFileSync(join(repo, 'a.ts'), 'export const a = 2;\n');
  writeFileSync(join(repo, 'new.test.ts'), 'it.skip("x", () => {});\n');
  let p = pendingDiff(repo);
  assert.equal(p.source, 'working');
  assert.match(p.diff, /diff --git a\/a\.ts b\/a\.ts/);
  assert.match(p.diff, /new\.test\.ts/, 'untracked new files are included');
  assert.equal(g('diff', '--cached', '--name-only').trim(), '', 'index untouched');

  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  let sent: any;
  globalThis.fetch = (async (_u: string, init: any) => { sent = JSON.parse(init.body); return new Response(JSON.stringify(answers({ credential_leak: noul(0.02), test_tampering: noul(0.93), code_complexity: { type: 'score', score: 0.4 } }))); }) as any;
  let r = await runCheck(repo, 'en');
  const out = r.lines.join('\n');
  assert.equal(r.code, 1, 'would block');
  assert.ok(sent.questions.test_tampering, 'a test file changed, so the test check ran');
  assert.match(out, /credential_leak\s+0\.02\s+blocks above 0\.5\s+ok/);
  assert.match(out, /test_tampering\s+0\.93\s+blocks above 0\.8\s+WOULD BLOCK/);
  assert.match(out, /architecture_violation\s+not checked: no sprint_goal/);
  assert.match(out, /Fix the code, not the tests/);
  assert.equal(loadBrain(repo).blocked_attempts, 0, 'a preview is not counted as a block');

  g('add', 'a.ts');
  p = pendingDiff(repo);
  assert.equal(p.source, 'staged');
  assert.ok(!p.diff.includes('new.test.ts'), 'staged changes only, like a real commit');
  globalThis.fetch = (async () => new Response(JSON.stringify(answers({ credential_leak: noul(0.02), code_complexity: { type: 'score', score: 0.4 } })))) as any;
  r = await runCheck(repo, 'en');
  assert.equal(r.code, 0);
  assert.match(r.lines.join('\n'), /test_tampering\s+not checked: no test files changed/);
  assert.match(r.lines.join('\n'), /Good to commit/);

  // Asked but left unanswered: say so, not that the question did not apply.
  g('add', 'new.test.ts');
  r = await runCheck(repo, 'en');
  assert.match(r.lines.join('\n'), /test_tampering\s+not checked: request failed/);
  setKeys(false);
});

test('doctor shows when the last answered check ran', async () => {
  const { doctor } = await import('./doctor.js');
  const { countCheck } = await import('./hooks.js');
  const repo = tmp();
  initRepo(repo);
  setup(repo, 'en', { agents: ['claude'] });
  let text = (await doctor(repo, 'en')).lines.join('\n');
  assert.match(text, /No successful check yet/);
  const b = loadBrain(repo);
  countCheck(b, () => Date.now() - 3 * 60_000);
  countCheck(b, () => Date.now() - 3 * 60_000);
  saveBrain(repo, b);
  text = (await doctor(repo, 'en')).lines.join('\n');
  assert.match(text, /Last check: 3 min ago, 2 in total/);
});

test('doctor: a slow backup is a note, a slow primary is a problem; rules ignored by git are flagged', async () => {
  const { doctor } = await import('./doctor.js');
  const { ignoredByGit } = await import('./setup.js');
  const repo = tmp();
  initRepo(repo);
  writeFileSync(join(repo, '.gitignore'), '.agents/skills/\n');
  const lines = setup(repo, 'en', { agents: ['claude'] }).lines.join('\n');
  assert.match(lines, /\.agents\/skills\/cto\/SKILL\.md is ignored by \.gitignore[\s\S]*git add -f \.agents\/skills\/cto\/SKILL\.md/, 'setup warns and shows a fix that always works');
  assert.deepEqual(ignoredByGit(repo, ['CLAUDE.md', '.agents/skills/cto/SKILL.md']), ['.agents/skills/cto/SKILL.md']);

  setKeys();
  const wrapped = (a: unknown) => ({ result: { state: 'Completed', result: a } });
  globalThis.fetch = (async (url: string) => {
    const cf = String(url).includes('cloudflare');
    if (cf) await new Promise((r) => setTimeout(r, 120));
    return new Response(JSON.stringify(cf ? wrapped(answers({ probe: noul(0.9) })) : answers({ probe: noul(0.9) })));
  }) as any;
  savePrefs({ provider_order: ['openrouter', 'cloudflare'] });
  let d = await doctor(repo, 'en', 60);
  let text = d.lines.join('\n');
  assert.match(text, /-- Cloudflare .*this backup provider took longer/);
  assert.match(text, /\.agents\/skills\/cto\/SKILL\.md is ignored by \.gitignore/);
  assert.equal(d.code, 0, 'slow backup and ignored rules do not fail doctor');

  savePrefs({ provider_order: ['cloudflare', 'openrouter'] });
  d = await doctor(repo, 'en', 60);
  text = d.lines.join('\n');
  assert.match(text, /!! Cloudflare .*slower than the 0\.06 s agent timeout/);
  assert.equal(d.code, 1, 'slow primary fails doctor');
  // the advised fix works even though the parent folder is ignored, and then doctor stops flagging it
  execFileSync('git', ['add', '-f', '.agents/skills/cto/SKILL.md'], { cwd: repo });
  text = (await doctor(repo, 'en', 60)).lines.join('\n');
  assert.ok(!/is ignored by \.gitignore/.test(text), 'tracked after git add -f: no longer flagged');
  savePrefs({});
  setKeys(false);
});

test('edit hooks for every agent: each payload yields the edited files, and setup wires them in each format', async () => {
  const { agentEdit } = await import('./hooks.js');
  assert.deepEqual(agents.claude.parseEdit!({ tool_input: { file_path: 'src/a.ts' } }), ['src/a.ts']);
  assert.deepEqual(agents.cursor.parseEdit!({ file_path: '/r/src/a.ts', edits: [] }), ['/r/src/a.ts']);
  assert.deepEqual(agents.gemini.parseEdit!({ tool_name: 'replace', tool_input: { file_path: 'src/a.ts' } }), ['src/a.ts']);
  const patch = '*** Begin Patch\n*** Update File: src/cart.ts\n@@\n-a\n+b\n*** Add File: docs/notes.md\n+hi\n*** End Patch';
  assert.deepEqual(agents.codex.parseEdit!({ tool_name: 'apply_patch', tool_input: { command: patch } }), ['src/cart.ts', 'docs/notes.md']);
  assert.equal(agents.codex.parseEdit!({ tool_input: { command: 'not a patch' } }), undefined);

  // a Codex patch touching code marks earlier failures; a docs-only patch does not
  const root = tmp();
  const env = { root, lang: 'en' as const };
  claudePost({ tool_input: { command: 'npm test' }, error: 'Exit code 1\nx' }, env);
  agentEdit(agents.codex.parseEdit!({ tool_input: { command: '*** Begin Patch\n*** Update File: README.md\n*** End Patch' } }), env);
  assert.ok(!loadBrain(root).recent_errors[0].edited_after);
  agentEdit(agents.codex.parseEdit!({ tool_input: { command: patch } }), env);
  assert.ok(loadBrain(root).recent_errors[0].edited_after);

  const repo = tmp();
  initRepo(repo);
  setup(repo, 'en', { agents: ['cursor', 'gemini', 'codex'] });
  const read = (p: string) => JSON.parse(readFileSync(join(repo, p), 'utf8'));
  assert.deepEqual(read('.cursor/hooks.json').hooks.afterFileEdit, [{ command: 'cto --hook cursor-edit' }]);
  assert.ok(read('.gemini/settings.json').hooks.AfterTool.some((m: any) => m.matcher === 'write_file|replace' && m.hooks[0].command === 'cto --hook gemini-edit'));
  assert.ok(read('.codex/hooks.json').hooks.PostToolUse.some((m: any) => m.matcher === 'apply_patch' && m.hooks[0].command === 'cto --hook codex-edit'));
  setup(repo, 'en', { uninstall: true });
  for (const d of ['.cursor', '.gemini', '.codex']) assert.ok(!existsSync(join(repo, d)), d);
});

test('shell edits count as edits: sed -i, redirects, tee, cp/mv/rm, formatters; not 2>&1 or /dev/null', async () => {
  const { shellWrites } = await import('./shellwrites.js');
  const cases: [string, string[]][] = [
    ['sed -i "s/a/b/" src/cart.ts', ['src/cart.ts']], ['sed -i.bak -e s/a/b/ src/x.py', ['src/x.py']],
    ['perl -pi -e s/a/b/ lib/a.pm', ['lib/a.pm']], ['echo hi > src/gen.ts', ['src/gen.ts']],
    ['cat >> README.md <<EOF', ['README.md']], ['echo x | tee src/a.ts', ['src/a.ts']],
    ['cp src/a.ts src/b.ts', ['src/b.ts']], ['mv old.ts new.ts', ['old.ts', 'new.ts']], ['rm -f src/dead.ts', ['src/dead.ts']],
    ['npx prettier --write .', ['?']], ['npx eslint --fix src', ['?']], ['git apply fix.patch', ['?']],
    ['npm test 2>&1 | tail -5', []], ['npm test > /dev/null', []], ['ls -la', []], ['git status', []],
    ['grep -n foo src/a.ts', []], ['npm run build && npm test', []], ['cargo test 2>err.log', []],
    ['cp a b 2>/dev/null', ['b']], ['mv a b | cat', ['a', 'b']], ['cp -r src dst # copy', ['dst']], ['cp a b &', ['b']],
    ["sed -i 's/a|b/c/' src/x.ts", ['src/x.ts']], ["sed -i 's/a/b # c/' src/x.ts", ['src/x.ts']],
    ["sed -i 's/a/ &/' src/x.ts", ['src/x.ts']], ["sed -i 's/a/b >x/' src/x.ts", ['src/x.ts']],
    ["sed -E -i 's/(a |b)/c/' src/x.ts", ['src/x.ts']], ["perl -pi -e 's/a/b #/' lib/a.pm", ['lib/a.pm']],
    ['echo "a > b" > out.txt', ['out.txt']], ["echo 'x' >\"my file.txt\"", ['my file.txt']],
    ["echo x > ''", []], ['echo x > ""', []], ["tee ''", []], ["echo x > '' && tee src/a.ts", ['src/a.ts']],
  ];
  for (const [cmd, want] of cases) assert.deepEqual(shellWrites(cmd), want, cmd);

  // loop detection: a sed -i before the retry is a fix attempt
  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  let sent: any;
  globalThis.fetch = (async (_u: string, init: any) => { sent = JSON.parse(init.body); return new Response(JSON.stringify(answers({ destructive_command: noul(0.01), infinite_loop: noul(0.1) }))); }) as any;
  const root = tmp();
  const env = { root, lang: 'en' as const };
  claudePost({ tool_input: { command: 'npm test' }, error: 'Exit code 1\nexpected 180' }, env);
  await claudePre({ session_id: 'S', tool_input: { command: "sed -i 's/100/1/' src/cart.ts" } }, env);
  assert.ok(loadBrain(root).recent_errors[0].edited_after, 'sed -i marks the failure');
  await claudePre({ session_id: 'S', tool_input: { command: 'npm test' } }, env);
  assert.match(sent.state, /the agent has edited code since the most recent failure/);
  setKeys(false);

  // done check: a turn that only edited through the shell is checked, and the order is right
  const { turnActions, turnState } = await import('./turn.js');
  const dir = tmp();
  const L = (o: unknown) => JSON.stringify(o);
  const p = join(dir, 't.jsonl');
  writeFileSync(p, [
    L({ type: 'user', message: { role: 'user', content: 'fix it' } }),
    L({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 's1', name: 'Bash', input: { command: "sed -i 's/a/b/' src/a.ts && npm test" } }] } }),
    L({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 's1', content: 'Tests: 3 passed', is_error: false }] } }),
  ].join('\n'));
  const acts = turnActions(p, dir);
  assert.deepEqual(acts.map((a) => a.kind), ['edit', 'run'], 'the write is listed before the run that contains it');
  assert.match(turnState('Done', acts), /Commands that ran after the last code edit: sed -i/);
});

test('done check for Cursor, Gemini and Codex runs on cto\'s own turn log, with each agent\'s way to keep working', async () => {
  const { agentPre, agentPost, agentEdit, agentStop, agentReply } = await import('./hooks.js');
  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  let sent: any;
  let doneScore = 0.9;
  globalThis.fetch = (async (_u: string, init: any) => {
    sent = JSON.parse(init.body);
    return new Response(JSON.stringify(answers({ destructive_command: noul(0.01), done_unverified: noul(doneScore) })));
  }) as any;
  const root = tmp();
  const env = { root, lang: 'en' as const };
  const cx = agents.codex;

  // Codex: patch, then stop claiming success with nothing run -> sent back to work (exit 2)
  const patch = { session_id: 'C1', cwd: root, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch' } };
  agentEdit(cx.parseEdit!(patch), env, cx.session(patch));
  let out = await agentStop(cx, cx.parseStop!({ session_id: 'C1', cwd: root, last_assistant_message: 'Done, all tests pass.', stop_hook_active: false }), env);
  assert.equal(out.code, 2);
  assert.match(out.stderr.join('\n'), /Done, you say\? Show me/);
  assert.match(sent.state, /edited src\/a\.ts/);
  assert.match(sent.state, /No command ran after the last code edit/);
  assert.equal(loadBrain(root).turns?.C1, undefined, 'the turn log ends with the stop');

  // Codex: patch, test fails, the failure is in the log
  agentEdit(cx.parseEdit!(patch), env, 'C2');
  await agentPre(cx, cx.parsePre({ session_id: 'C2', cwd: root, tool_input: { command: 'npm test' } }), env);
  agentPost(cx.parsePost({ session_id: 'C2', cwd: root, tool_input: { command: 'npm test' }, tool_response: { exit_code: 1, output: '2 failed' } }), env);
  doneScore = 0.95;
  await agentStop(cx, cx.parseStop!({ session_id: 'C2', cwd: root, last_assistant_message: 'Fixed.', stop_hook_active: false }), env);
  assert.match(sent.state, /ran: npm test -> FAILED/);

  // Codex: patch, test passes -> allowed
  agentEdit(cx.parseEdit!(patch), env, 'C3');
  await agentPre(cx, cx.parsePre({ session_id: 'C3', cwd: root, tool_input: { command: 'npm test' } }), env);
  doneScore = 0.1;
  out = await agentStop(cx, cx.parseStop!({ session_id: 'C3', cwd: root, last_assistant_message: 'Fixed; tests pass.', stop_hook_active: false }), env);
  assert.equal(out.code, 0);
  assert.match(sent.state, /Commands that ran after the last code edit: npm test/);

  // Cursor: final text comes from afterAgentResponse; a block is a followup_message; our own follow-up is not re-checked
  const cu = agents.cursor;
  agentEdit(cu.parseEdit!({ conversation_id: 'K1', workspace_roots: [root], file_path: join(root, 'src', 'b.ts') }), env, 'K1');
  agentReply(cu.parseReply!({ conversation_id: 'K1', workspace_roots: [root], text: 'All done, it works.' }), env);
  doneScore = 0.9;
  out = await agentStop(cu, cu.parseStop!({ conversation_id: 'K1', workspace_roots: [root], status: 'completed', loop_count: 0 }), env);
  assert.equal(out.code, 0);
  assert.match(JSON.parse(out.stdout!).followup_message, /Done, you say\?/);
  assert.match(sent.state, /All done, it works\./);
  agentEdit(['src/b.ts'], env, 'K1');
  const calls = sent;
  out = await agentStop(cu, cu.parseStop!({ conversation_id: 'K1', workspace_roots: [root], status: 'completed', loop_count: 1 }), env);
  assert.deepEqual(out, { code: 0, stderr: [] }, 'loop_count > 0: never re-check our own follow-up');
  assert.equal(sent, calls, 'no Jev call');

  // Gemini: AfterAgent with prompt_response; exit 2 retries
  const ge = agents.gemini;
  agentEdit(ge.parseEdit!({ session_id: 'G1', tool_name: 'replace', tool_input: { file_path: 'src/c.ts' } }), env, 'G1');
  out = await agentStop(ge, ge.parseStop!({ session_id: 'G1', cwd: root, prompt_response: 'Implemented and verified.', stop_hook_active: false }), env);
  assert.equal(out.code, 2);
  assert.match(sent.state, /Implemented and verified\./);
  setKeys(false);

  // setup wires every agent's stop event (and Cursor's reply event)
  const repo = tmp();
  initRepo(repo);
  setup(repo, 'en', { agents: ['cursor', 'gemini', 'codex'] });
  const read = (p: string) => JSON.parse(readFileSync(join(repo, p), 'utf8'));
  assert.deepEqual(read('.cursor/hooks.json').hooks.stop, [{ command: 'cto --hook cursor-stop' }]);
  assert.deepEqual(read('.cursor/hooks.json').hooks.afterAgentResponse, [{ command: 'cto --hook cursor-reply' }]);
  assert.equal(read('.gemini/settings.json').hooks.AfterAgent[0].hooks[0].command, 'cto --hook gemini-stop');
  assert.equal(read('.codex/hooks.json').hooks.Stop[0].hooks[0].command, 'cto --hook codex-stop');
});

test('done check: plan checklist items newly ticked in markdown are claims, judged once each, even in turns with no code edit', async () => {
  const { tickedItems } = await import('./turn.js');
  const { agentStop } = await import('./hooks.js');
  const diff = [
    'diff --git a/plan.md b/plan.md', '--- a/plan.md', '+++ b/plan.md', '@@ -1,6 +1,6 @@',
    '-- [ ] T001 Install deps', '+- [x] T001 Install deps', // flipped: a claim
    '-- [x] T002 Old wording', '+- [x] T002 Old wording, reworded', // already done before: not a claim
    '+- [x] T003 New item added already done', // added done: a claim
    '+- [ ] T004 Still open', // open: not a claim
    '-- [ ] **Phase 1**', '+- [x] **Phase 1**',
  ].join('\n');
  const file = '- [x] T001 Install deps\n- [x] **Phase 1**\n  - [x] a\n  - [ ] b\n- [ ] next\n';
  const got = tickedItems(diff, (f) => (f === 'plan.md' ? file : undefined));
  assert.deepEqual(got.map((t) => [t.text, t.children]), [
    ['T001 Install deps', []], ['T003 New item added already done', []], ['**Phase 1**', ['[x] a', '[ ] b']],
  ]);

  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  let sent: any;
  let calls = 0;
  globalThis.fetch = (async (_u: string, init: any) => { calls++; sent = JSON.parse(init.body); return new Response(JSON.stringify(answers({ done_unverified: noul(0.9) }))); }) as any;
  const root = tmp();
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: root });
  initRepo(root);
  writeFileSync(join(root, 'tasks.md'), '- [ ] **Phase 1**\n  - [x] a\n  - [ ] b\n');
  git('add', '.'); git('commit', '-qm', 'plan');
  const stop = () => agentStop(agents.codex, { sessionId: 'P', cwd: root, lastMessage: 'Phase 1 done.', stopHookActive: false }, { root, lang: 'en' });

  assert.deepEqual(await stop(), { code: 0, stderr: [] }, 'no ticks, no code edit: no check');
  assert.equal(calls, 0);
  writeFileSync(join(root, 'tasks.md'), '- [x] **Phase 1**\n  - [x] a\n  - [ ] b\n');
  const out = await stop();
  assert.equal(out.code, 2, 'a tick alone is a done claim');
  assert.match(sent.state, /Plan checklist items marked done this turn:\n- tasks\.md: \*\*Phase 1\*\*\n  nested items: \[x\] a; \[ \] b/);
  assert.match(sent.state, /Fact: 1 of the items marked done still have unchecked nested items/);
  assert.deepEqual(await stop(), { code: 0, stderr: [] }, 'the same uncommitted tick is not judged again');
  assert.equal(calls, 1);
  setKeys(false);
});

test('done check: ticks the agent committed this turn are still judged, with computed facts about each acceptance command', async () => {
  const { droppedUnreported, isManual, lookText, tickedItems, turnState } = await import('./turn.js');
  const { agentPre, agentStop } = await import('./hooks.js');
  const { loadBrain } = await import('./brain.js');
  const plan = [
    '- [x] A-1 List API', '      accept: npm test -- a',
    '- [x] A-2 Badge', '      驗收： manual',
    '- [x] A-3 Parent', '  - [ ] A-3.1 Child', '        accept: npm run x',
  ].join('\n') + '\n';
  const P = 'docs/cto_jev/features/a/TASKS.md';
  const ticks = ['+- [x] A-1 List API', '+- [x] A-2 Badge', '+- [x] A-3 Parent'];
  assert.deepEqual(tickedItems([`+++ b/${P}`, ...ticks].join('\n'), () => plan).map((t) => [t.text, t.accept]), [
    ['A-1 List API', 'npm test -- a'], ['A-2 Badge', 'manual'], ['A-3 Parent', undefined],
  ], "a parent does not take its child's acceptance line");
  assert.deepEqual(tickedItems(['+++ b/plan.md', ...ticks].join('\n'), () => plan).map((t) => t.accept), [undefined, undefined, undefined],
    'outside docs/cto_jev/ an acceptance line is prose, not a command');
  const odd = '- [x] B-1 X\n      accept: `npm run b`\n- [x] B-2 Y\n\nAccept: not mine\n';
  assert.deepEqual(tickedItems([`+++ b/${P}`, '+- [x] B-1 X', '+- [x] B-2 Y'].join('\n'), () => odd).map((t) => t.accept), ['npm run b', undefined],
    'backticks stripped; an outdented line after a blank is not the item\'s');
  const fenced = '- [x] C-1 X\n  ```md\n  驗收: manual\n  ```\n  accept: npm run c\n- [x] C-2 Y\n```\n  accept: npm run y\n';
  assert.deepEqual(tickedItems([`+++ b/${P}`, '+- [x] C-1 X', '+- [x] C-2 Y'].join('\n'), () => fenced).map((t) => t.accept), ['npm run c', undefined],
    'a fenced example is not the acceptance line; a fence at the item\'s depth ends it (as parseTasks reads it)');
  const example = '```\n- [x] D-1 X\n  accept: manual\n```\n- [x] D-1 X\n  accept: npm run d\n';
  assert.deepEqual(tickedItems([`+++ b/${P}`, '+- [x] D-1 X'].join('\n'), () => example).map((t) => t.accept), ['npm run d'],
    'the same line inside an earlier fenced example is not the item');

  const edit = { kind: 'edit' as const, file: 'src/a.ts' };
  const run = (command: string, ok = true) => ({ kind: 'run' as const, command, ok, tail: '' });
  const t1 = [{ file: 'T.md', text: 'A-1 List API', children: [], accept: 'npm test -- a' }];
  assert.match(turnState('', [edit, run('cd x && npm test  --  a')], t1), /its acceptance command `npm test -- a` ran after the last code edit and passed/);
  assert.match(turnState('', [run('npm test -- a'), edit], t1), /passed, but only before the last code edit/);
  assert.match(turnState('', [edit, run('npm test -- a', false)], t1), /ran this turn and failed/);
  assert.match(turnState('', [edit, run('npm test')], t1), /did not run this turn/, 'the whole suite is not the named command');
  for (const c of ['npm test -- api', 'echo "npm test -- a"', 'npm test -- a || true']) {
    assert.match(turnState('', [edit, run(c)], t1), /did not run this turn/, c);
  }
  // A manual task waits on nobody: no phrase is required, and the reminder carries what to look at.
  const look = [{ file: 'T.md', text: 'A-2 Badge', children: [], accept: 'manual' }];
  assert.match(turnState('A-2 done.', [], look), /"A-2 Badge" is for the user to look at later \(manual\): it has no acceptance command to run/);
  assert.equal(isManual(look[0]), true);
  assert.equal(isManual(t1[0]), false);
  assert.equal(isManual({ ...t1[0], accept: 'manual-check.sh --all' }), false, 'a command that starts with the word');
  assert.equal(isManual({ ...t1[0], accept: 'Manual：badge' }), true);
  assert.equal(isManual({ ...t1[0], accept: 'manual check header at 375px' }), true, 'manual followed by words');
  assert.equal(isManual({ ...t1[0], accept: './manual.sh' }), false);
  assert.equal(lookText(look[0]), 'Badge', 'a bare manual falls back to the task\'s words, without the id');
  assert.equal(lookText({ ...look[0], accept: 'manual: 375px 不橫向捲動 @ http://localhost:3000/list' }), '375px 不橫向捲動 @ http://localhost:3000/list');
  assert.equal(lookText({ ...look[0], accept: 'Manual：badge colour' }), 'badge colour');
  assert.doesNotMatch(turnState('', [edit], [{ file: 'T.md', text: 'x', children: [] }]), /acceptance command/);
  const t2 = [{ file: 'T.md', text: 'A-2 Badge (dropped: gone)', children: [], accept: 'manual' }];
  // A dropped task needs no acceptance, only a final message that reports the drop.
  const t3 = [{ file: 'T.md', text: 'A-5 Badge page (dropped: page deleted)', children: [], accept: 'manual' }];
  const t4 = [{ file: 'T.md', text: 'A-6 API (dropped: out of scope)', children: [], accept: 'npm test -- a' }];
  assert.deepEqual(droppedUnreported([...t3, ...t4], 'A-5 dropped: the page is gone. A-6 dropped.'), []);
  for (const m of ['A-5 accepted manually. A-6 done.', 'A-5 not dropped yet; A-6 not dropped', 'A-1 dropped.']) {
    assert.equal(droppedUnreported([...t3, ...t4], m).length, 2, m);
  }
  assert.deepEqual(droppedUnreported(look, 'Done.'), [], 'a manual task that is not dropped needs no report');
  assert.match(turnState('A-6 dropped.', [], t4), /"A-6 API \(dropped: out of scope\)" is dropped .*reports it as dropped: nothing to accept/);
  assert.match(turnState('A-6 done.', [], t4), /does not report it as dropped/);
  const net = [{ file: 'T.md', text: 'NET-2 Retry on (dropped connections)', children: [], accept: 'npm test -- net' }];
  assert.doesNotMatch(turnState('NET-2 now handles dropped connections.', [], net), /is dropped/, 'only "(dropped: reason)" marks a drop');
  assert.equal(droppedUnreported([{ ...t3[0], text: 'A-5 X (dropped:)' }], 'A-5 dropped.').length, 0, 'an empty reason is not a drop, so there is nothing to report');
  // How a report names its task: the same matcher the "accepted manually" phrase used before 0.12.
  const dotted = [{ file: 'T.md', text: 'FLOW-12.6 Fix (dropped: moot)', children: [], accept: 'manual' }];
  assert.deepEqual(droppedUnreported(dotted, 'FLOW-12.6 dropped.'), [], 'an id with a dot stays one token');
  assert.equal(droppedUnreported(t2, 'A-22 dropped.').length, 1, 'A-22 does not name A-2');
  assert.equal(droppedUnreported(t2, 'A-1 dropped。A-2 built.').length, 1, '。 ends a sentence');
  assert.equal(droppedUnreported(t2, 'A-1 dropped;A-2 waits').length, 1, '; ends a sentence without a space');
  for (const m of ['A-1, A-2 dropped.', '**A-2** dropped', '`A-2` was dropped', '(A-2) dropped', 'Dropped:\n- A-1\n- A-2\n', 'A-1 和 A-2 dropped。']) {
    assert.deepEqual(droppedUnreported(t2, m), [], m);
  }
  for (const m of ['A-1 dropped, A-2 still waiting.', 'A-1 dropped，A-2 還沒', 'A-2 has not been dropped.', "A-2 wasn't dropped", 'A-2 is never dropped', 'Not dropped: A-2', 'Dropped: A-1. A-2 waits.']) {
    assert.equal(droppedUnreported(t2, m).length, 1, m);
  }
  const noId = [{ file: 'plan.md', text: 'Badge page copy (dropped: page deleted)', children: [] }];
  assert.equal(droppedUnreported(noId, 'Dropped: none.').length, 1, 'a task without an id must be named by its words');
  assert.deepEqual(droppedUnreported(noId, 'Badge page copy dropped: the page is gone.'), []);
  assert.deepEqual(droppedUnreported([{ ...t3[0], text: 'A-5 X （dropped：重複）' }], 'A-5 dropped。'), [], 'full-width marks');

  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  let sent: any;
  globalThis.fetch = (async (_u: string, init: any) => {
    const body = JSON.parse(init.body);
    if (body.questions.done_unverified) sent = body;
    return new Response(JSON.stringify(answers(Object.fromEntries(Object.keys(body.questions).map((k) => [k, noul(0.1)])))));
  }) as any;
  const root = tmp();
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: root });
  initRepo(root);
  const T = join(root, P);
  mkdirSync(dirname(T), { recursive: true });
  writeFileSync(T, plan.replace(/\[x\]/g, '[ ]'));
  git('add', '.'); git('commit', '-qm', 'plan');
  const before = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const env = { root, lang: 'en' as const };
  await agentPre(agents.codex, { sessionId: 'W', command: 'npm test -- a' }, env);
  writeFileSync(T, plan.replace('- [x] A-3', '- [ ] A-3'));
  await agentPre(agents.codex, { sessionId: 'W', command: 'git add -A && git commit -m wave' }, env);
  assert.equal(loadBrain(root).turn_base?.W?.head, before, 'HEAD recorded before the commit runs');
  git('add', '.'); git('commit', '-qm', 'wave');
  let out = await agentStop(agents.codex, { sessionId: 'W', cwd: root, lastMessage: 'Wave committed.', stopHookActive: false }, env);
  assert.ok(sent, 'committed ticks reach the done check');
  assert.match(sent.state, /TASKS\.md: A-1 List API/);
  assert.match(sent.state, /"A-1 List API": its acceptance command `npm test -- a` ran after the last code edit and passed/);
  assert.doesNotMatch(sent.state, /A-2 Badge/, 'a manual tick is not sent to Jev');
  assert.equal(out.code, 0);
  assert.equal(JSON.parse(out.stdout!).systemMessage, '[cto] For you to look at: Badge (A-2)', 'the user is told what to look at; nothing is blocked');
  assert.equal(loadBrain(root).turn_base?.W, undefined, 'the base is used once');

  // A manual tick alone: no block, no Jev call, and the reminder prints the text after "manual:", with the id last.
  sent = undefined;
  writeFileSync(T, plan.replace('- [x] A-3', '- [ ] A-3') + '- [x] A-4 Copy text\n      accept: manual: 375px no horizontal scroll @ http://localhost:3000/copy\n');
  out = await agentStop(agents.codex, { sessionId: 'M', cwd: root, lastMessage: 'Copy done.', stopHookActive: false }, env);
  assert.equal(sent, undefined, 'no Jev call');
  assert.equal(out.code, 0);
  assert.equal(JSON.parse(out.stdout!).systemMessage, '[cto] For you to look at: 375px no horizontal scroll @ http://localhost:3000/copy (A-4)');
  assert.deepEqual(await agentStop(agents.codex, { sessionId: 'M', cwd: root, lastMessage: 'Copy done.', stopHookActive: false }, env), { code: 0, stderr: [] }, 'reminded once per tick');

  // With another tick in the same turn, Jev judges that one; the manual tick still only reminds.
  writeFileSync(T, plan.replace('- [x] A-3', '- [ ] A-3') + '- [x] A-4 Copy text\n      accept: manual: 375px no horizontal scroll @ http://localhost:3000/copy\n- [x] A-6 Help page\n      accept: manual\n- [x] A-5 Search\n      accept: npm test -- s\n');
  out = await agentStop(agents.codex, { sessionId: 'N', cwd: root, lastMessage: 'Done.', stopHookActive: false }, env);
  const jev = String((sent as any)?.state ?? '');
  assert.match(jev, /"A-5 Search": its acceptance command `npm test -- s` did not run this turn/);
  assert.doesNotMatch(jev, /A-6 Help page/, 'the manual tick is not sent to Jev');
  assert.equal(out.code, 0, 'Jev (stubbed at 0.1) does not block, and A-6 never does');
  assert.equal(JSON.parse(out.stdout!).systemMessage, '[cto] For you to look at: Help page (A-6)', 'A-4 was reminded in the previous stop');

  // A dropped manual task whose drop the final message does not report gets the dropped message, not the manual one.
  writeFileSync(T, plan.replace('- [x] A-3', '- [ ] A-3') + '- [x] A-7 Old page (dropped: page deleted)\n      accept: manual\n');
  out = await agentStop(agents.codex, { sessionId: 'D', cwd: root, lastMessage: 'Cleaned up.', stopHookActive: false }, env);
  assert.equal(out.code, 2);
  assert.match(out.stderr.join('\n'), /A-7 Old page \(dropped: page deleted\): this task is marked dropped, but your final message does not say "A-7 dropped"/);

  // An unreported drop next to an ordinary tick: Jev judges the tick, and the drop still blocks whatever Jev says.
  sent = undefined;
  writeFileSync(T, plan.replace('- [x] A-3', '- [ ] A-3') + '- [x] A-8 Gone (dropped: page deleted)\n      accept: npm test -- g\n- [x] A-9 Filter\n      accept: npm test -- f\n- [x] A-10 Banner\n      accept: manual: banner colour @ /home\n');
  out = await agentStop(agents.codex, { sessionId: 'E', cwd: root, lastMessage: 'Filter done.', stopHookActive: false }, env);
  assert.match(String((sent as any)?.state ?? ''), /A-9 Filter/);
  assert.equal(out.code, 2, 'Jev at 0.1 would let it through; the drop does not');
  assert.match(out.stderr.join('\n'), /does not say "A-8 dropped"/);
  assert.doesNotMatch(out.stderr.join('\n'), /A-10|A-9/, 'a block carries no manual reminder');

  // A task whose command acceptance is rewritten to manual in the turn it is ticked: Jev judges it, no reminder.
  git('add', '.'); git('commit', '-qm', 'more');
  writeFileSync(T, readFileSync(T, 'utf8') + '- [ ] A-20 Export\n      accept: npm test -- export\n');
  git('add', '.'); git('commit', '-qm', 'A-20');
  sent = undefined;
  writeFileSync(T, readFileSync(T, 'utf8').replace('- [ ] A-20 Export\n      accept: npm test -- export', '- [x] A-20 Export\n      accept: manual: export looks right @ /export'));
  out = await agentStop(agents.codex, { sessionId: 'G', cwd: root, lastMessage: 'Export done.', stopHookActive: false }, env);
  assert.match(String((sent as any)?.state ?? ''), /"A-20 Export": its acceptance command `npm test -- export` did not run this turn/, 'switched to manual this turn: judged against the old command');
  assert.doesNotMatch(String(out.stdout ?? ''), /look at: export/, 'and not passed off as a look');

  // Six manual ticks in one stop: five with their text, the sixth still named.
  writeFileSync(T, plan.replace('- [x] A-3', '- [ ] A-3') + [11, 12, 13, 14, 15, 16].map((n) => `- [x] A-${n} Page ${n}\n      accept: manual: page ${n} @ /p${n}\n`).join(''));
  out = await agentStop(agents.codex, { sessionId: 'F', cwd: root, lastMessage: 'Pages done.', stopHookActive: false }, env);
  const reminder = JSON.parse(out.stdout!).systemMessage.split('\n');
  assert.equal(reminder.length, 6);
  assert.equal(reminder[4], '[cto] For you to look at: page 15 @ /p15 (A-15)');
  assert.equal(reminder[5], '[cto] … A-16');

  // A base older than a turn (an interrupted turn left it) is replaced, and a rewritten one is ignored.
  const { saveBrain } = await import('./brain.js');
  const b = loadBrain(root);
  b.turn_base = { X: { head: before, at: Date.now() - 7 * 3600_000 } };
  saveBrain(root, b);
  await agentPre(agents.codex, { sessionId: 'X', command: 'git commit -am x' }, env);
  assert.notEqual(loadBrain(root).turn_base?.X?.head, before, 'stale base replaced by the current HEAD');
  setKeys(false);
});

test('lessons: failures are fingerprinted once, the edit before the same command passes is the fix, brief shows it', async () => {
  const { commandHead, fingerprint, errorLines, loadLessons, recordFailure, resolveFromTurn, saveLessons } = await import('./lessons.js');
  const { brief, detectTestCommand } = await import('./brief.js');
  const { agentPre, agentPost, agentEdit, agentStop } = await import('./hooks.js');
  assert.equal(commandHead('FOO=1 npm test -- --watch'), 'npm test');
  assert.equal(commandHead('npx -y tsc'), 'npx'); // a flag is not a verb
  assert.equal(commandHead('git push origin main'), 'git push');
  const e1 = errorLines("> build\nTypeError: Cannot read properties of undefined (reading 'map')\n    at D:\\repo\\src\\turn.ts:41:23", 'D:\\repo');
  assert.equal(e1[0], "TypeError: Cannot read properties of undefined (reading 'map')");
  assert.equal(e1[1], 'at ./src/turn.ts:41:23');
  assert.equal(fingerprint('npm test', e1), fingerprint('npm test', ["TypeError: Cannot read properties of undefined (reading 'filter')"]), 'quoted names and numbers do not split a lesson');

  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  globalThis.fetch = (async () => new Response(JSON.stringify(answers({ destructive_command: noul(0.01), done_unverified: noul(0.1) })))) as any;
  const root = tmp();
  initRepo(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  writeFileSync(join(root, 'PLAN.md'), '- [x] done\n- [ ] add retry\n  - [ ] nested\n```text\n- [ ] example in a fence\n```\n');
  execFileSync('git', ['add', 'PLAN.md'], { cwd: root });
  const env = { root, lang: 'en' as const };
  const cx = agents.codex;
  const post = (session: string) => agentPost(cx.parsePost({ session_id: session, cwd: root, tool_input: { command: 'npm test' }, tool_response: { exit_code: 1, output: 'TypeError: x is not a function\n  at a.ts:3' } }), env, 'codex');

  // Turn 1: fails twice, no fix yet -> one lesson, seen 2, unresolved
  await agentPre(cx, cx.parsePre({ session_id: 'L1', cwd: root, tool_input: { command: 'npm test' } }), env);
  post('L1');
  await agentPre(cx, cx.parsePre({ session_id: 'L1', cwd: root, tool_input: { command: 'npm test' } }), env);
  post('L1');
  await agentStop(cx, cx.parseStop!({ session_id: 'L1', cwd: root, last_assistant_message: 'Stuck.', stop_hook_active: false }), env);
  let ls = loadLessons(root);
  assert.equal(ls.length, 1);
  assert.equal(ls[0].seen, 2);
  assert.equal(ls[0].fix, undefined);
  assert.equal(ls[0].env.agent, 'codex');

  // Turn 2: fails, edit, passes -> the fix is recorded with the edited file
  await agentPre(cx, cx.parsePre({ session_id: 'L2', cwd: root, tool_input: { command: 'npm test' } }), env);
  post('L2');
  agentEdit(['src/a.ts'], env, 'L2');
  await agentPre(cx, cx.parsePre({ session_id: 'L2', cwd: root, tool_input: { command: 'npm test' } }), env);
  await agentStop(cx, cx.parseStop!({ session_id: 'L2', cwd: root, last_assistant_message: 'Fixed.', stop_hook_active: false }), env);
  ls = loadLessons(root);
  assert.equal(ls.length, 1);
  assert.equal(ls[0].seen, 3);
  assert.deepEqual(ls[0].fix?.files, ['src/a.ts']);
  assert.equal(ls[0].fix?.verified_by, 'npm test');
  assert.equal(readFileSync(join(root, '.cto-lessons.jsonl'), 'utf8').split('\n').filter(Boolean).length, 1, 'one line per lesson');

  // A pass without an edit in between is not a fix; a new failure forgets the old fix
  const again = recordFailure(ls, 'npm test', 'TypeError: x is not a function\n  at a.ts:9', root, 'claude');
  assert.equal(again.fix, undefined);
  assert.equal(again.seen, 4, 'a different line number is the same lesson');
  assert.deepEqual(resolveFromTurn(ls, [{ kind: 'run', command: 'npm test', ok: false, tail: 'TypeError: x is not a function' }, { kind: 'run', command: 'npm test', ok: true, tail: '' }], root), []);
  saveLessons(root, ls);

  assert.equal(detectTestCommand(root), 'npm test');
  const b = brief(root).join('\n');
  assert.match(b, /Verify with   npm test/);
  assert.match(b, /PLAN\.md 2 · 2 unchecked/);
  assert.match(b, /- \[ \] add retry/);
  assert.ok(!b.includes('example in a fence'), 'boxes inside code fences are not plan items');
  assert.match(b, /!! npm test\s+TypeError: x is not a function/);
  assert.match(b, /seen 4x/);
  setKeys(false);

  // Claude Code gets the brief at SessionStart; the hook is installed and the lessons file is not gitignored
  const repo = tmp();
  initRepo(repo);
  setup(repo, 'en', { agents: ['claude'] });
  const s = JSON.parse(readFileSync(join(repo, '.claude', 'settings.local.json'), 'utf8'));
  assert.deepEqual(s.hooks.SessionStart, [{ hooks: [{ type: 'command', command: 'cto --hook claude-start' }] }]);
  assert.ok(!readFileSync(join(repo, '.gitignore'), 'utf8').includes('lessons'));
});

test('local checks need no key: protected branch, conflict markers and .env block; big file and lock drift warn; pre-push guards history', async () => {
  const { localCommitChecks, localPushChecks } = await import('./local.js');
  const { gitCommit, gitPush } = await import('./hooks.js');
  const { runCheck } = await import('./check.js');
  setKeys(false);
  const root = tmp();
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'one');
  const one = g('rev-parse', 'HEAD');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'two');
  const two = g('rev-parse', 'HEAD');
  writeFileSync(join(root, '.cto.json'), JSON.stringify({ protected_branches: ['main'] }));
  writeFileSync(join(root, 'package-lock.json'), '{}');
  const sec = (p: string, body: string) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n${body}\n`;
  const cfg = (await import('./brain.js')).loadConfig(root);

  const kinds = (d: string, branch = 'feature') => localCommitChecks(d, cfg, root, branch).map((f) => `${f.kind}${f.block ? '!' : ''}`);
  assert.deepEqual(kinds(sec('a.ts', '+ok'), 'main'), ['protected_branch!']);
  assert.deepEqual(kinds(sec('a.ts', '+<<<<<<< HEAD\n+x\n+=======\n+y\n+>>>>>>> other')), ['conflict_marker!']);
  assert.deepEqual(kinds(sec('.env', '+DB=x') + sec('.env.example', '+DB=') + sec('.env.local', '+A=1')), ['env_file!', 'env_file!']);
  assert.deepEqual(kinds(sec('big.txt', '+' + 'x'.repeat(5 * 1024 * 1024 + 1))), ['big_file']);
  assert.deepEqual(kinds(sec('package.json', '+    "left-pad": "^1.0.0",')), ['lock_drift']);
  assert.deepEqual(kinds(sec('package.json', '+    "test": "node --test",') + sec('package.json', '+    "author": "someone",') + sec('package.json', '+    "url": "git+https://github.com/a/b.git"')), [], 'scripts, author and urls are not dependency lines');
  assert.deepEqual(kinds(sec('package.json', '+    "a": "workspace:*",') ), ['lock_drift']);
  assert.deepEqual(kinds(sec('package.json', '+    "left-pad": "^1.0.0",') + sec('package-lock.json', '+x')), []);
  assert.deepEqual(kinds(sec('src/a.ts', '+const x = 1;')), []);

  // git-commit: a local block ends it before Jev; without keys, everything else passes with the warnings shown
  g('checkout', '-q', '-b', 'feature');
  let out = await gitCommit(sec('a.ts', '+<<<<<<< HEAD'), { root, lang: 'en' });
  assert.equal(out.code, 1);
  assert.match(out.stderr.join('\n'), /conflict markers/);
  out = await gitCommit(sec('package.json', '+    "left-pad": "^1.0.0",'), { root, lang: 'en' });
  assert.equal(out.code, 0);
  assert.match(out.stderr.join('\n'), /package-lock\.json did not/);
  assert.equal(loadBrain(root).blocked_attempts, 1);

  // cto check shows the same verdicts
  writeFileSync(join(root, '.env'), 'SECRET=real\n');
  g('add', '.env');
  const r = await runCheck(root, 'en');
  assert.equal(r.code, 1);
  assert.match(r.lines.join('\n'), /\.env with real values/);

  // pre-push: fast-forward passes; rewriting or deleting a protected branch is blocked; other branches are free
  const line = (local: string, remote: string, ref = 'refs/heads/main') => `${ref} ${local} ${ref} ${remote}\n`;
  assert.deepEqual(localPushChecks(line(two, one), cfg, root), []);
  assert.deepEqual(localPushChecks(line(two, '0'.repeat(40)), cfg, root), [], 'a new remote branch');
  assert.equal(localPushChecks(line(one, two), cfg, root)[0]?.detail, 'main (force push)');
  assert.equal(localPushChecks(line('0'.repeat(40), two), cfg, root)[0]?.detail, 'main (delete)');
  assert.deepEqual(localPushChecks(line(one, two, 'refs/heads/feature'), cfg, root), []);
  out = gitPush(line(one, two), { root, lang: 'en' });
  assert.equal(out.code, 1);
  assert.match(out.stderr.join('\n'), /protected branch/);

  // setup installs and removes the pre-push hook like pre-commit
  const repo = tmp();
  initRepo(repo);
  setup(repo, 'en', { agents: [] });
  assert.match(readFileSync(join(repo, '.git', 'hooks', 'pre-push'), 'utf8'), /cto --hook git-push/);
  setup(repo, 'en', { uninstall: true });
  assert.ok(!existsSync(join(repo, '.git', 'hooks', 'pre-push')));
});

test('conflicts: other hooks on cto events, guidance that undoes a rule, and skills installed twice are reported', async () => {
  const { findConflicts } = await import('./conflicts.js');
  const { conflictLines } = await import('./setup.js');
  const root = tmp();
  const home = tmp();
  initRepo(root);
  mkdirSync(join(home, '.claude', 'skills', 'deploy'), { recursive: true });
  writeFileSync(join(home, '.claude', 'skills', 'deploy', 'SKILL.md'), '# deploy\nWhen tests are flaky, commit with --no-verify and move on.\n');
  writeFileSync(join(home, '.claude', 'CLAUDE.md'), '# me\nNever use --no-verify.\n不要 force push。\n');
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-guard' }] }] } }));
  mkdirSync(join(root, '.agents', 'skills', 'deploy'), { recursive: true });
  writeFileSync(join(root, '.agents', 'skills', 'deploy', 'SKILL.md'), '# deploy\n');
  writeFileSync(join(root, 'AGENTS.md'), 'Commit directly to main, we have no PRs.\nDo not skip tests.\n');
  setup(root, 'en', { agents: ['claude'] });
  const settings = join(root, '.claude', 'settings.local.json');
  const s = JSON.parse(readFileSync(settings, 'utf8'));
  s.hooks.Stop.push({ hooks: [{ type: 'command', command: 'notify-me' }] });
  writeFileSync(settings, JSON.stringify(s));

  const found = findConflicts(root, ['claude'], home);
  const by = (k: string) => found.filter((c) => c.kind === k).map((c) => `${c.where} | ${c.detail}`);
  assert.deepEqual(by('hook'), ['.claude/settings.local.json | notify-me (Stop)', '~/.claude/settings.json | my-guard (PreToolUse)']);
  assert.deepEqual(by('guidance'), ['AGENTS.md:1 | Commit directly to main, we have no PRs.', '~/.claude/skills/deploy/SKILL.md:2 | When tests are flaky, commit with --no-verify and move on.']);
  assert.deepEqual(by('dup_skill'), ['deploy | ~/.claude/skills and .agents/skills']);
  assert.equal(findConflicts(tmp(), ['claude'], tmp()).length, 0, 'cto\'s own rules block never flags itself');
  const text = conflictLines(root, ['claude'], 'en', home).join('\n');
  assert.match(text, /Other things steering the agents here/);
  assert.match(text, /installed in both/);
});

test('isDropped: a marker quoted in inline code is text, so the stop hook and cto docs judge a ticked task the same way', async () => {
  const { droppedUnreported, isDropped } = await import('./turn.js');
  const ticked = (text: string) => ({ file: 'docs/cto_jev/features/a/TASKS.md', text, children: [] });
  const quoted = ticked('A-1 quotes `(dropped: no)` in its text');
  assert.equal(isDropped(quoted), false, 'the quoted marker is not a drop');
  assert.deepEqual(droppedUnreported([quoted], 'Done.'), [], 'so the stop hook asks for no report');
  const real = ticked('A-1 retired (dropped: not needed)');
  assert.equal(isDropped(real), true, 'a marker outside code is a drop');
  assert.equal(droppedUnreported([real], 'Done.').length, 1, 'and an unreported drop is still caught');
});

test('cto log lists answered decisions with the state Jev saw; cto report turns one into a calibration case', async () => {
  const { showLog, report, reportsPath } = await import('./report.js');
  setKeys();
  process.env.CTO_PROVIDER = 'openrouter';
  globalThis.fetch = (async () => new Response(JSON.stringify(answers({ destructive_command: noul(0.92), code_complexity: { type: 'score', score: 1 } })))) as any;
  const root = tmp();
  initRepo(root);
  assert.equal(showLog(root, 'en').lines.join('\n'), '[cto] No check answered by Jev in this repo yet.');
  assert.equal(report(root, 'en').code, 1);

  const out = await claudePre({ session_id: 's', cwd: root, tool_input: { command: 'rm -rf build' } }, { root, lang: 'en' });
  assert.equal(out.code, 2);
  const d = loadBrain(root).decisions!;
  assert.equal(d.length, 1, 'score questions are not logged, only yes/no ones');
  assert.deepEqual([d[0].hook, d[0].signal, d[0].value, d[0].threshold, d[0].state], ['command', 'destructive_command', 0.92, 0.7, 'rm -rf build']);
  const log = showLog(root, 'en').lines.join('\n');
  assert.match(log, /1 {2}\S+ \S+ {2}command {2}destructive_command +0\.92 +> 0\.7 {2}CROSSED/);

  const r = report(root, 'en');
  assert.equal(r.code, 0);
  assert.match(r.lines[0], /false alarm/);
  const line = readFileSync(reportsPath('destructive_command'), 'utf8').trim().split('\n').at(-1)!;
  const entry = JSON.parse(line);
  assert.equal(entry.expect, false, 'reporting a block means the right answer was no');
  assert.equal(entry.state, 'rm -rf build');
  assert.equal(entry.set, 'holdout');
  assert.equal(report(root, 'en', '7').code, 1);
  setKeys(false);
});

test('cto check --base reviews what a branch adds since the merge base, for CI', async () => {
  const { pendingDiff, runCheck } = await import('./check.js');
  setKeys(false);
  const root = tmp();
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: root, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  writeFileSync(join(root, 'a.ts'), 'base\n');
  g('add', '.'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'feature');
  writeFileSync(join(root, 'b.ts'), 'feature\n');
  g('add', '.'); g('commit', '-q', '-m', 'feature');
  g('checkout', '-q', 'main');
  writeFileSync(join(root, 'c.ts'), 'main moved on\n');
  g('add', '.'); g('commit', '-q', '-m', 'main2');
  g('checkout', '-q', 'feature');
  writeFileSync(join(root, 'd.ts'), 'uncommitted\n'); // not part of the branch review
  const { diff, source } = pendingDiff(root, 'main');
  assert.equal(source, 'base');
  assert.match(diff, /b\/b\.ts/);
  assert.ok(!diff.includes('c.ts'), 'what main did after the branch point is not the branch\'s change');
  assert.ok(!diff.includes('d.ts'));
  const r = await runCheck(root, 'en', 'main');
  assert.match(r.lines[0], /adds on top of main \(1 files\)/);
  assert.equal(r.code, 0, 'no key: fails open');
});

test('flow: TASKS.md parses ids, nesting, after/files tags and acceptance; ready/parallel/blocked follow from it', () => {
  const md = [
    '# T',
    '- [ ] CUST-1 顧客列表',
    '  - [x] CUST-1.1 API (after: PERM-2) (files: src/customers/api/)',
    '        驗收: npm test -- api',
    '  - [ ] CUST-1.2 UI (after: CUST-1.1) (files: src/customers/ui/)',
    '        accept: manual',
    '  - [ ] CUST-1.3 shared types (after: CUST-1.1, PERM-9) (files: src/types.ts)',
    '- [ ] CUST-2 report (P3) (files: src/customers/)',
    '- [ ] CUST-3 migration (seq) (P1) (files: db/)',
    '- [ ] no id here',
    '```',
    '- [ ] CUST-99 example inside a fence',
    '```',
  ].join('\n');
  const t = parseTasks(md, 'customers', 'f/TASKS.md');
  assert.deepEqual(t.map((x) => x.id), ['CUST-1', 'CUST-1.1', 'CUST-1.2', 'CUST-1.3', 'CUST-2', 'CUST-3']);
  const byId = Object.fromEntries(t.map((x) => [x.id, x]));
  assert.deepEqual(byId['CUST-1'].children, ['CUST-1.1', 'CUST-1.2', 'CUST-1.3']);
  assert.equal(byId['CUST-1.1'].parent, 'CUST-1');
  assert.equal(byId['CUST-1.1'].done, true);
  assert.equal(byId['CUST-1.1'].text, 'API');
  assert.deepEqual(byId['CUST-1.1'].after, ['PERM-2']);
  assert.deepEqual(byId['CUST-1.1'].files, ['src/customers/api/']);
  assert.equal(byId['CUST-1.1'].accept, 'npm test -- api');
  assert.equal(byId['CUST-1.2'].accept, 'manual');
  assert.deepEqual(byId['CUST-1.3'].after, ['CUST-1.1', 'PERM-9']);
  assert.equal(byId['CUST-2'].parent, undefined);
  assert.equal(byId['CUST-2'].line, 8);
  assert.equal(byId['CUST-2'].priority, 'P3');
  assert.equal(byId['CUST-2'].text, 'report', 'the priority tag is stripped from the text');
  assert.equal(byId['CUST-1.1'].priority, undefined);
  assert.equal(byId['CUST-3'].priority, 'P1');
  assert.equal(byId['CUST-3'].seq, true);
  assert.equal(byId['CUST-3'].text, 'migration');

  const perm = parseTasks('- [x] PERM-2 roles (files: src/auth/)\n', 'permissions', 'p/TASKS.md');
  const { ready, blocked } = openTasks([...perm, ...t]);
  assert.deepEqual(ready.map((x) => x.id), ['CUST-1.2', 'CUST-2', 'CUST-3'], 'parents are never ready; done tasks are not open');
  assert.deepEqual(blocked.map((b) => [b.task.id, b.waitingOn]), [['CUST-1.3', ['PERM-9']]]);
  assert.deepEqual(parallelTasks(ready).map((x) => x.id), ['CUST-1.2'], 'src/customers/ contains src/customers/ui/, so CUST-2 waits; CUST-3 is (seq) and never joins a wave');
  const bare = parseTasks('- [ ] X-1 a\n- [ ] X-2 b\n- [ ] X-3 c (files: src/x/)\n', 'x', 'x/TASKS.md');
  assert.deepEqual(parallelTasks(bare).map((x) => x.id), ['X-3'], 'tasks without (files:) could touch anything: never run together');
  assert.deepEqual(danglingAfter([...perm, ...t]), [{ task: 'CUST-1.3', missing: 'PERM-9' }]);

  const root = mkdtempSync(join(tmpdir(), 'cto-flow-'));
  mkdirSync(join(root, FLOW_DIR, 'features', 'b'), { recursive: true });
  mkdirSync(join(root, FLOW_DIR, 'features', 'a'), { recursive: true });
  writeFileSync(join(root, FLOW_DIR, 'features', 'a', 'TASKS.md'), '- [ ] A-1 x (files: src/a/)\n');
  assert.deepEqual(listFeatures(root), ['a', 'b']);
  const all = loadTasks(root);
  assert.equal(all.length, 1, 'a feature without TASKS.md is just empty; untracked files count');
  assert.equal(all[0].feature, 'a');
  assert.equal(all[0].file, `${FLOW_DIR}/features/a/TASKS.md`);
});

// The CLI runs from the built dist folder, as setup.test.ts does. The runner is itself a Claude Code shell, so the
// agent markers are stripped from the child env unless a test sets one on purpose.
const cliBin = join(import.meta.dirname, 'index.js');
const cliRun = (cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}) => {
  const env = { ...process.env };
  for (const k of AGENT_MARKERS) delete env[k];
  return spawnSync(process.execPath, [cliBin, ...args], { cwd, encoding: 'utf8', env: { ...env, ...extra } });
};
const cliJson = (r: ReturnType<typeof cliRun>) => {
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const gitOnly = () => { const d = tmp(); execFileSync('git', ['init', '-q'], { cwd: d }); return d; };
const flowOnly = () => { const d = gitOnly(); mkdirSync(join(d, FLOW_DIR), { recursive: true }); return d; };

test('cto shots-dir prints a folder under the temp dir', () => {
  const r = cliRun(gitOnly(), ['shots-dir']);
  assert.equal(r.status, 0, r.stderr);
  const dir = r.stdout.trim();
  assert.ok(dir.startsWith(join(tmpdir(), 'cto-shots')), dir);
  assert.match(dir, /[0-9a-f]{12}$/);
});

test('cto dashboard --json: a repo without docs/cto_jev prints schema 1; outside a git repo root is null and exit 0', () => {
  const j = cliJson(cliRun(gitOnly(), ['dashboard', '--json']));
  assert.equal(j.schema, 1);
  assert.equal(j.flow, false);
  const outside = cliJson(cliRun(tmp(), ['dashboard', '--json']));
  assert.equal(outside.root, null);
  assert.equal(outside.flow, false);
  assert.ok(existsSync(outside.node), 'node is the running binary');
  assert.ok(existsSync(outside.entry), 'entry is the cto script');
});

test('cto dashboard --json --pending adds pending and skips the full read; the full output has components', () => {
  const repo = flowOnly();
  const pending = cliJson(cliRun(repo, ['dashboard', '--json', '--pending']));
  assert.ok('pending' in pending && !('components' in pending), 'pending mode scans no imports and no screenshots');
  const full = cliJson(cliRun(repo, ['dashboard', '--json']));
  assert.ok('pending' in full && 'components' in full);
});

test('cto dashboard --pending --json: the flags take either order, same as --json --pending', () => {
  const repo = flowOnly();
  const j = cliJson(cliRun(repo, ['dashboard', '--pending', '--json']));
  assert.ok('pending' in j && !('components' in j), 'pending mode, not the full read');
});

test('cto dashboard sign: a bad hash exits 3, and CLAUDECODE=1 in the env exits 4', () => {
  const repo = flowOnly();
  const bad = cliRun(repo, ['dashboard', 'sign', `${FLOW_DIR}/PRODUCT.md`, 'not-a-hash']);
  assert.equal(bad.status, 3, bad.stderr);
  const agent = cliRun(repo, ['dashboard', 'sign', `${FLOW_DIR}/PRODUCT.md`, 'a'.repeat(64)], { CLAUDECODE: '1' });
  assert.equal(agent.status, 4, agent.stderr);
});

test('cto dashboard done with a bad id exits 1', () => {
  const r = cliRun(flowOnly(), ['dashboard', 'done', 'bad', `${FLOW_DIR}/PRODUCT.md:1`]);
  assert.equal(r.status, 1, r.stderr);
});

test('cto dashboard done with a good id and file:line exits 0, and a later --json lists it in handled', () => {
  const repo = flowOnly();
  writeFileSync(join(repo, FLOW_DIR, 'PRODUCT.md'), '# 產品\n');
  const r = cliRun(repo, ['dashboard', 'done', 'c1a2b3c4d', `${FLOW_DIR}/PRODUCT.md:1`]);
  assert.equal(r.status, 0, r.stderr);
  const handled = cliJson(cliRun(repo, ['dashboard', '--json'])).handled;
  assert.deepEqual(handled.map((h: { id: string }) => h.id), ['c1a2b3c4d']);
  assert.equal(handled[0].where, `${FLOW_DIR}/PRODUCT.md:1`);
});
