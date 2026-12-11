import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, promises as fs, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, hostError, mockHost, mountWorker, test } from 'orca/testing';
import type { JsonValue, PluginEvents } from 'orca/worker';
import * as worker from './worker';
import type { Dashboard, InboxItem, Worktree } from './protocol';

// cto is never run for real: the worker's runner is swapped for a stub that answers by the argv it was given.
const CTO = { node: 'C:/node/node.exe', entry: 'D:/cto/dist/index.js' };
const CAPS = ['storage:own', 'workspace:read', 'workspace:write', 'agent:read', 'terminal:send'];
const SHOT_MAX = 700 * 1024;
const realRun = worker.runner.run;
const realPath = process.env.PATH;
const WIN = process.platform === 'win32';
const CTO_NAME = WIN ? 'cto.cmd' : 'cto';
// A folder on PATH that holds a cto shim (never executed: the runner is stubbed).
const BIN = mkdtempSync(join(tmpdir(), 'cto-bin-'));
writeFileSync(join(BIN, CTO_NAME), '');
const ESC = String.fromCharCode(0x1b);
const ETX = String.fromCharCode(3);
const LF = String.fromCharCode(10);

type Call = { file: string; args: string[]; cwd: string; shell: boolean };
type Reply = (call: Call) => worker.RunResult | Promise<worker.RunResult>;
type Sent = { terminalId: string; text: string; enter: boolean };

const ok = (stdout: string, code = 0): worker.RunResult => ({ code, stdout, tooLarge: false, timedOut: false });
const dash = (extra: Record<string, unknown> = {}) => JSON.stringify({
  schema: 1, node: CTO.node, entry: CTO.entry, flow: true, root: 'R', branch: 'main', stage: 'build', lang: 'en',
  pending: { signoff: [], assumed: [], leftForUser: [], manual: [] }, handled: [], ...extra,
});
const notRepo = JSON.stringify({ schema: 1, node: CTO.node, entry: CTO.entry, flow: false, root: null, branch: null });
// The only runner call that is not the node/entry pair is the cto lookup (the shim path).
const isLookup = (c: Call) => c.file !== CTO.node;
const defaultReply: Reply = (c) => (isLookup(c) ? ok(notRepo) : c.args.includes('sign') ? ok('signed') : ok(dash()));

let calls: Call[] = [];
let reply: Reply = defaultReply;
beforeEach(() => {
  calls = [];
  reply = defaultReply;
  process.env.PATH = [BIN, realPath ?? ''].join(delimiter);
  worker.runner.run = async (file, args, opts) => {
    const c = { file, args: [...args], cwd: opts.cwd, shell: opts.shell };
    calls.push(c);
    return reply(c);
  };
});
afterEach(() => { worker.runner.run = realRun; process.env.PATH = realPath; });

const runsOf = (args: string) => calls.filter((c) => c.file === CTO.node && c.args.includes(args));
const wt = (id: string, extra: Record<string, unknown> = {}) => ({
  id, kind: 'worktree', name: `name-${id}`, path: `C:/repo/${id}`, branch: 'main', hostId: 'local',
  status: { state: 'done', unread: false, terminalCount: 1, lastActivityAt: null }, ...extra,
});
const agent = (terminalId: string, state = 'done', extra: Record<string, unknown> = {}) => ({
  terminalId, title: 'claude', agent: 'claude', state, stateStartedAt: 1, ...extra,
});

function makeHost(o: {
  workspaces?: unknown[]; agents?: () => unknown[]; accepted?: () => boolean; storage?: Record<string, JsonValue>;
  results?: Record<string, unknown>;
} = {}) {
  return mockHost({
    capabilities: CAPS,
    storage: o.storage,
    results: {
      'workspace.list': () => ({ workspaces: o.workspaces ?? [wt('A'), wt('B')], truncated: false }),
      'agents.list': () => ({ agents: o.agents?.() ?? [] }),
      'terminal.sendText': () => ({ accepted: o.accepted?.() ?? true }),
      'workspace.open': { opened: true },
      'editor.open': { opened: true },
      'terminal.focus': { focused: true },
      ...o.results,
    },
  });
}

const sendsOf = (w: { host: { callsOf(m: string): unknown[] } }) => w.host.callsOf('terminal.sendText') as Sent[];
const inboxOf = (w: { host: { data(): { storage: Record<string, unknown> } } }) => (w.host.data().storage.inbox ?? []) as InboxItem[];
const seed = (id: string, workspace: string, extra: Partial<InboxItem> = {}): InboxItem => ({
  id, workspace, kind: 'assumed', file: 'docs/cto_jev/features/a/SPEC.md', line: 12, quote: '- Assumed: X', text: `reply ${id}`,
  createdAt: 1, sentAt: null, terminalId: null, terminalTitle: null, handled: null, ...extra,
});
const agentEvent = (ws: string, terminalId: string | undefined, state: 'done' | 'working' | 'waiting' | 'blocked',
  mainState?: 'done' | 'working' | 'waiting' | 'blocked'): PluginEvents['agent.status.changed'] => ({
  workspaceId: null, workspaceListId: ws, paneKey: 'pane-1', state, receivedAt: 1,
  ...(terminalId === undefined ? {} : { terminalId }),
  ...(mainState === undefined ? {} : { mainAgent: { state: mainState, stateStartedAt: 1 } }),
});
// A repo folder on disk, so the worker can find the quoted line in it.
async function tempRepo(lines: string[]): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'cto-plugin-'));
  await fs.mkdir(join(dir, 'docs/cto_jev/features/a'), { recursive: true });
  await fs.writeFile(join(dir, 'docs/cto_jev/features/a/SPEC.md'), lines.join('\n'));
  return dir;
}
const specLines = (quoteAt: number) => Array.from({ length: 20 }, (_, i) => (i + 1 === quoteAt ? '- Assumed: X' : `line ${i + 1}`));

test('worker finds cto once from outside any worktree, then runs it with execFile args and no shell', async () => {
  const w = await mountWorker(worker, { host: makeHost() });
  await w.request('data.get', { id: 'A', full: true });
  await w.request('data.get', { id: 'B', full: false });
  const lookups = calls.filter(isLookup);
  assert.equal(lookups.length, 1);
  // The absolute shim from PATH runs in its own folder; only Windows goes through cmd.exe, with the path quoted.
  assert.equal(lookups[0].file, WIN ? `"${join(BIN, CTO_NAME)}"` : join(BIN, CTO_NAME));
  assert.equal(lookups[0].shell, WIN);
  assert.equal(lookups[0].cwd, dirname(join(BIN, CTO_NAME)));
  const runs = calls.filter((c) => c.file === CTO.node);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0], { file: CTO.node, args: [CTO.entry, 'dashboard', '--json'], cwd: 'C:/repo/A', shell: false });
  assert.deepEqual(runs[1].args, [CTO.entry, 'dashboard', '--json', '--pending']);
});

test('data.get answers cto_not_found when cto is missing, and looks again on the next call', async () => {
  reply = (c) => (isLookup(c) ? ok('', 1) : ok(dash()));
  const w = await mountWorker(worker, { host: makeHost() });
  assert.deepEqual(await w.request('data.get', { id: 'A', full: true }), { error: 'cto_not_found', detail: 'Orca cannot find cto on PATH' });
  assert.equal(calls.filter(isLookup).length, 1);
  reply = defaultReply;
  const again = (await w.request('data.get', { id: 'A', full: true })) as Dashboard;
  assert.equal(again.schema, 1);
  assert.equal(calls.filter(isLookup).length, 2);
});

test('data.get answers too_large for output over 900 KB or a tooLarge run', async () => {
  const w = await mountWorker(worker, { host: makeHost() });
  reply = (c) => (isLookup(c) ? ok(notRepo) : ok('x'.repeat(900_001)));
  assert.deepEqual(await w.request('data.get', { id: 'A', full: true }), { error: 'too_large', detail: 'name-A' });
  reply = (c) => (isLookup(c) ? ok(notRepo) : { code: null, stdout: '', tooLarge: true, timedOut: false });
  assert.deepEqual(await w.request('data.get', { id: 'A', full: true }), { error: 'too_large', detail: 'name-A' });
  assert.ok(runsOf('--json').length === 2);
});

test('data.get answers failed on a timeout or a non-zero exit', async () => {
  const w = await mountWorker(worker, { host: makeHost() });
  reply = (c) => (isLookup(c) ? ok(notRepo) : { code: null, stdout: '', tooLarge: false, timedOut: true });
  assert.deepEqual(await w.request('data.get', { id: 'A', full: true }), { error: 'failed', detail: 'cto timed out' });
  reply = (c) => (isLookup(c) ? ok(notRepo) : ok('', 1));
  assert.deepEqual(await w.request('data.get', { id: 'A', full: true }), { error: 'failed', detail: 'cto exited with 1' });
});

test('at most 4 cto processes run at once', async () => {
  let active = 0;
  let peak = 0;
  reply = async (c) => {
    if (isLookup(c)) return ok(notRepo);
    active++;
    peak = Math.max(peak, active);
    await new Promise((done) => setImmediate(done));
    active--;
    return ok(dash());
  };
  const ids = Array.from({ length: 10 }, (_, i) => `W${i}`);
  const w = await mountWorker(worker, { host: makeHost({ workspaces: ids.map((id) => wt(id)) }) });
  const out = await Promise.all(ids.map((id) => w.request('data.get', { id, full: false })));
  assert.equal(out.length, 10);
  assert.equal(runsOf('--json').length, 10);
  assert.equal(peak, 4);
});

test('worktrees skips SSH, folder and WSL workspaces', async () => {
  const w = await mountWorker(worker, {
    host: makeHost({
      workspaces: [
        wt('A'),
        wt('S', { hostId: 'ssh:x' }),
        wt('F', { kind: 'folder' }),
        wt('L', { path: '\\\\wsl.localhost\\Ubuntu\\x' }),
        wt('M', { path: '\\\\wsl$\\Ubuntu\\x' }),
      ],
    }),
  });
  const { worktrees } = await w.request('worktrees', {});
  assert.deepEqual(worktrees.map((x: Worktree) => x.id), ['A']);
  assert.equal(worktrees[0].state, 'done');
  assert.ok(w.host.callsOf('workspace.list').length > 0);
});

test('data.get writes the handled entries into the inbox', async () => {
  const w = await mountWorker(worker, { host: makeHost({ storage: { inbox: [seed('c1a2b3c4d', 'A')] } }) });
  reply = (c) => (isLookup(c) ? ok(notRepo) : ok(dash({
    handled: [{ id: 'c1a2b3c4d', where: 'docs/cto_jev/features/a/SPEC.md:14', at: '2026-12-10T00:00:00.000Z' }],
  })));
  await w.request('data.get', { id: 'A', full: true });
  const [item] = inboxOf(w);
  assert.deepEqual(item.handled, { where: 'docs/cto_jev/features/a/SPEC.md:14', at: '2026-12-10T00:00:00.000Z' });
});

test('sign runs cto with the path and hash, and reads the exit codes', async () => {
  const path = 'docs/cto_jev/features/orders/CONCEPT.md';
  const hash = 'b'.repeat(64);
  let signCode = 0;
  reply = (c) => {
    if (isLookup(c)) return ok(notRepo);
    if (c.args.includes('sign')) return ok('', signCode);
    return ok(dash({ pending: { signoff: [{ path, name: 'orders', status: 'draft', hash, text: 'doc' }], assumed: [], leftForUser: [], manual: [] } }));
  };
  const w = await mountWorker(worker, { host: makeHost() });
  // A fresh worker has no memory of the pending docs: the path is checked after a full re-read.
  assert.deepEqual(await w.request('sign', { id: 'A', path, hash }), { ok: true });
  const signs = runsOf('sign');
  assert.equal(signs.length, 1);
  assert.deepEqual(signs[0], { file: CTO.node, args: [CTO.entry, 'dashboard', 'sign', path, hash], cwd: 'C:/repo/A', shell: false });
  signCode = 2;
  assert.equal(((await w.request('sign', { id: 'A', path, hash })) as { error: string }).error, 'changed');
  signCode = 3;
  assert.equal(((await w.request('sign', { id: 'A', path, hash })) as { error: string }).error, 'refused');
  signCode = 4;
  assert.equal(((await w.request('sign', { id: 'A', path, hash })) as { error: string }).error, 'refused');
  signCode = 1;
  assert.equal(((await w.request('sign', { id: 'A', path, hash })) as { error: string }).error, 'failed');
  assert.equal(runsOf('sign').length, 5);
});

test('sign refuses a path outside the sign-off list without running cto', async () => {
  const w = await mountWorker(worker, { host: makeHost() });
  const hash = 'c'.repeat(64);
  assert.deepEqual(
    await w.request('sign', { id: 'A', path: 'docs/cto_jev/features/x&calc/CONCEPT.md', hash }),
    { error: 'refused', detail: 'not a sign-off doc' },
  );
  assert.deepEqual(
    await w.request('sign', { id: 'A', path: 'docs/cto_jev/features/orders/SPEC.md', hash }),
    { error: 'refused', detail: 'not a sign-off doc' },
  );
  // A path that is well formed but not pending in this worktree is refused after the re-read, still with no sign run.
  assert.deepEqual(
    await w.request('sign', { id: 'A', path: 'docs/cto_jev/PRODUCT.md', hash }),
    { error: 'refused', detail: 'not waiting for sign-off in this worktree' },
  );
  assert.ok(runsOf('--json').length > 0);
  assert.equal(runsOf('sign').length, 0);
});

test('item.send sends one line to a done agent, escaping the text and leaving the quote out', async () => {
  const repo = await tempRepo(specLines(12));
  try {
    const w = await mountWorker(worker, { host: makeHost({ workspaces: [wt('A', { path: repo })], agents: () => [agent('t1')] }) });
    const r = await w.request('item.send', {
      id: 'A',
      item: { kind: 'assumed', file: 'docs/cto_jev/features/a/SPEC.md', line: 12, quote: '- Assumed: X', text: '好\n改標題「x」| y' },
    });
    assert.deepEqual(r, { ok: true, sent: true });
    const sends = sendsOf(w);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].terminalId, 't1');
    assert.equal(sends[0].enter, true);
    const [item] = inboxOf(w);
    assert.ok(sends[0].text.includes(`${item.id} docs/cto_jev/features/a/SPEC.md:12 → 「好 改標題"x"／ y」`));
    assert.ok(sends[0].text.includes('cto dashboard done'));
    assert.ok(!sends[0].text.includes('\n'));
    assert.ok(!sends[0].text.includes('- Assumed: X'));
    assert.ok(item.sentAt !== null);
    assert.equal(item.terminalId, 't1');
    assert.equal(item.terminalTitle, 'claude');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('item.send points at the nearest matching line when the quote moved, and says so when it is gone', async () => {
  const repo = await tempRepo(specLines(15));
  try {
    const w = await mountWorker(worker, { host: makeHost({ workspaces: [wt('A', { path: repo })], agents: () => [agent('t1')] }) });
    // The zh-TW notice needs the worktree's language, which comes from a data.get.
    reply = (c) => (isLookup(c) ? ok(notRepo) : ok(dash({ lang: 'zh-TW' })));
    await w.request('data.get', { id: 'A', full: true });
    const draft = { kind: 'assumed' as const, file: 'docs/cto_jev/features/a/SPEC.md', line: 12, quote: '- Assumed: X', text: 'ok' };
    await w.request('item.send', { id: 'A', item: draft });
    assert.ok(sendsOf(w)[0].text.includes('docs/cto_jev/features/a/SPEC.md:15 →'));
    await fs.writeFile(join(repo, 'docs/cto_jev/features/a/SPEC.md'), 'nothing here');
    await w.request('item.send', { id: 'A', item: draft });
    const moved = sendsOf(w)[1].text;
    assert.ok(moved.includes('docs/cto_jev/features/a/SPEC.md（原本第 12 行，已移動，請依上下文找）'));
    assert.ok(!moved.includes('- Assumed: X'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('item.send refuses an empty text, a file that climbs out of the repo, and an unknown worktree', async () => {
  const w = await mountWorker(worker, { host: makeHost() });
  const base = { kind: 'comment' as const, file: 'a.md', line: 1, quote: null, text: 'hi' };
  assert.deepEqual(await w.request('item.send', { id: 'A', item: { ...base, text: '  ' } }), { error: 'refused' });
  assert.deepEqual(await w.request('item.send', { id: 'A', item: { ...base, file: '../x.md' } }), { error: 'refused' });
  assert.deepEqual(await w.request('item.send', { id: 'nope', item: base }), { error: 'refused' });
  assert.equal(w.host.callsOf('terminal.sendText').length, 0);
  assert.equal(inboxOf(w).length, 0);
});

test('item.send returns sent false when no agent is done, and the item waits', async () => {
  let agents = [agent('t1', 'working')];
  const w = await mountWorker(worker, { host: makeHost({ agents: () => agents }) });
  const r = await w.request('item.send', { id: 'A', item: { kind: 'comment', file: null, line: null, quote: null, text: 'hi' } });
  assert.deepEqual(r, { ok: true, sent: false });
  assert.ok(w.host.callsOf('agents.list').length > 0);
  assert.equal(sendsOf(w).length, 0);
  assert.equal(inboxOf(w)[0].sentAt, null);
  agents = [agent('t1', 'done')];
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.equal(sendsOf(w).length, 1);
});

test('comments left while the agent works go out in messages that fit 4,096 characters, the rest on the next done', async () => {
  let agents = [agent('t1', 'working')];
  const w = await mountWorker(worker, { host: makeHost({ agents: () => agents }) });
  const item = (c: string) => ({ kind: 'comment' as const, file: null, line: null, quote: null, text: c.repeat(2000) });
  await w.request('item.send', { id: 'A', item: item('a') });
  await w.request('item.send', { id: 'A', item: item('b') });
  assert.equal(inboxOf(w).length, 2);
  agents = [agent('t1', 'done')];
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.equal(sendsOf(w).length, 1);
  assert.ok(sendsOf(w)[0].text.length <= 4096);
  assert.ok(sendsOf(w)[0].text.includes('a'.repeat(2000)) && !sendsOf(w)[0].text.includes('b'.repeat(2000)));
  assert.deepEqual(inboxOf(w).map((i) => i.sentAt !== null), [true, false]);
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.equal(sendsOf(w).length, 2);
  assert.ok(sendsOf(w)[1].text.includes('b'.repeat(2000)));
  assert.deepEqual(inboxOf(w).map((i) => i.sentAt !== null), [true, true]);
});

test('a comment whose text and file path fill the cap still fits one terminal message, with the moved notice', async () => {
  const w = await mountWorker(worker, { host: makeHost({ agents: () => [agent('t1')] }) });
  const file = `docs/${'x'.repeat(195)}.md`;
  const item = (n: number) => ({ kind: 'assumed' as const, file, line: 3, quote: '- Assumed: gone', text: 'y'.repeat(n) });
  assert.deepEqual(await w.request('item.send', { id: 'A', item: item(3500 - file.length + 1) }), { error: 'refused' });
  assert.deepEqual(await w.request('item.send', { id: 'A', item: item(3500 - file.length) }), { ok: true, sent: true });
  assert.equal(sendsOf(w).length, 1);
  assert.ok(sendsOf(w)[0].text.length <= 4096, `length ${sendsOf(w)[0].text.length}`);
  assert.ok(sendsOf(w)[0].text.includes(file));
});

test('item.send refuses a quote that is neither a string nor null', async () => {
  const w = await mountWorker(worker, { host: makeHost({ agents: () => [agent('t1')] }) });
  const r = await w.request('item.send', { id: 'A', item: { kind: 'comment', file: null, line: null, text: 'hi' } as never });
  assert.deepEqual(r, { error: 'refused' });
  assert.equal(inboxOf(w).length, 0);
  assert.equal(sendsOf(w).length, 0);
});

test('item.send with two calls at once keeps both items in the inbox', async () => {
  const w = await mountWorker(worker, { host: makeHost() });
  const draft = { kind: 'comment' as const, file: null, line: null, quote: null, text: 'hi' };
  await Promise.all([w.request('item.send', { id: 'A', item: draft }), w.request('item.send', { id: 'A', item: draft })]);
  assert.equal(inboxOf(w).length, 2);
});

test('manual writes the fixed text in the worktree language', async () => {
  const w = await mountWorker(worker, { host: makeHost() });
  reply = (c) => (isLookup(c) ? ok(notRepo) : ok(dash({ lang: 'zh-TW' })));
  await w.request('data.get', { id: 'A', full: true });
  assert.deepEqual(await w.request('manual', { id: 'A', taskId: 'ORD-3', ok: true }), { ok: true, sent: false });
  assert.equal(inboxOf(w)[0].text, 'ORD-3 manual 已確認');
  assert.ok(w.host.callsOf('agents.list').length > 0);
  reply = (c) => (isLookup(c) ? ok(notRepo) : ok(dash({ lang: 'en' })));
  await w.request('data.get', { id: 'A', full: true });
  await w.request('manual', { id: 'A', taskId: 'ORD-3', ok: false, text: '太擠' });
  assert.equal(inboxOf(w)[1].text, 'ORD-3 manual has a problem: 太擠');
  assert.deepEqual(await w.request('manual', { id: 'A', taskId: 'ORD-3', ok: false, text: ' ' }), { error: 'refused' });
  // A task id is bounded, so it cannot push one message over the terminal's limit.
  assert.deepEqual(await w.request('manual', { id: 'A', taskId: 'X'.repeat(65), ok: true }), { error: 'refused' });
  assert.equal(inboxOf(w).length, 2);
});

test('manual sends to a done agent in English', async () => {
  const w = await mountWorker(worker, { host: makeHost({ agents: () => [agent('t1')] }) });
  await w.request('manual', { id: 'A', taskId: 'ORD-3', ok: true });
  assert.equal(sendsOf(w).length, 1);
  assert.ok(sendsOf(w)[0].text.includes('ORD-3 manual confirmed'));
});

test('a done event sends the unsent items to the agent once, after agents.list confirms it', async () => {
  const agents = [agent('t1')];
  const w = await mountWorker(worker, {
    host: makeHost({ agents: () => agents, storage: { inbox: [seed('c1', 'A'), seed('c2', 'A')] } }),
  });
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.equal(sendsOf(w).length, 1);
  assert.equal(sendsOf(w)[0].terminalId, 't1');
  assert.ok(sendsOf(w)[0].text.includes('c1 '));
  assert.ok(sendsOf(w)[0].text.includes('c2 '));
  assert.ok(!sendsOf(w)[0].text.includes('- Assumed: X'));
  assert.ok(inboxOf(w).every((i) => i.sentAt !== null));
  // Sent items are not sent again.
  const lists = w.host.callsOf('agents.list').length;
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.equal(sendsOf(w).length, 1);
  assert.ok(w.host.callsOf('agents.list').length > lists);
});

test('a waiting, blocked or working agent is not sent to', async () => {
  const w = await mountWorker(worker, { host: makeHost({ agents: () => [agent('t1')], storage: { inbox: [seed('c1', 'A')] } }) });
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'waiting'));
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'blocked'));
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'working'));
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done', 'waiting'));
  assert.equal(sendsOf(w).length, 0);
  assert.equal(inboxOf(w)[0].sentAt, null);
  // Control: the same worker sends on done, so the calls above were refused on purpose.
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.equal(sendsOf(w).length, 1);
});

test('a done event sends nothing when agents.list no longer shows that terminal as done, or has no terminal', async () => {
  let agents: unknown[] = [];
  const w = await mountWorker(worker, { host: makeHost({ agents: () => agents, storage: { inbox: [seed('c1', 'A')] } }) });
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.ok(w.host.callsOf('agents.list').length > 0);
  assert.equal(sendsOf(w).length, 0);
  await w.emit('agent.status.changed', agentEvent('A', undefined, 'done'));
  assert.equal(sendsOf(w).length, 0);
  agents = [agent('t1')];
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.equal(sendsOf(w).length, 1);
});

test('an item stays unsent when sendText is not accepted, and the next done sends it', async () => {
  let accepted = false;
  const w = await mountWorker(worker, {
    host: makeHost({ agents: () => [agent('t1')], accepted: () => accepted, storage: { inbox: [seed('c1', 'A')] } }),
  });
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.equal(sendsOf(w).length, 1);
  assert.equal(inboxOf(w)[0].sentAt, null);
  accepted = true;
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.equal(sendsOf(w).length, 2);
  assert.ok(inboxOf(w)[0].sentAt !== null);
});

test('a done event is not sent when agents.list rejects, and the item stays', async () => {
  let failing = true;
  const w = await mountWorker(worker, {
    host: makeHost({
      storage: { inbox: [seed('c1', 'A')] },
      results: { 'agents.list': () => { if (failing) throw hostError('action_failed', 'no workspace'); return { agents: [agent('t1')] }; } },
    }),
  });
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.ok(w.host.callsOf('agents.list').length > 0);
  assert.equal(sendsOf(w).length, 0);
  assert.equal(inboxOf(w).length, 1);
  failing = false;
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.equal(sendsOf(w).length, 1);
});

test('workspace.removed drops only that worktree\'s unsent items', async () => {
  const w = await mountWorker(worker, {
    host: makeHost({
      storage: {
        inbox: [
          seed('c1', 'A'),
          seed('c2', 'B'),
          seed('c3', 'A', { sentAt: 5, terminalId: 't9' }),
        ],
      },
    }),
  });
  await w.emit('workspace.removed', { workspaceId: 'x', workspaceListId: 'A', kind: 'worktree', path: 'C:/repo/A' });
  assert.deepEqual(inboxOf(w).map((i) => i.id), ['c2', 'c3']);
});

test('the inbox drops handled items older than 30 days unless their line is still pending', async () => {
  const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
  const pendingLine = { file: 'docs/cto_jev/features/a/SPEC.md', line: 12, text: '- Assumed: X' };
  reply = (c) => (isLookup(c) ? ok(notRepo) : ok(dash({ pending: { signoff: [], assumed: [pendingLine], leftForUser: [], manual: [] } })));
  const w = await mountWorker(worker, {
    host: makeHost({
      storage: {
        inbox: [
          seed('h1', 'A', { file: 'docs/cto_jev/features/b/SPEC.md', line: 1, quote: 'gone', handled: { where: 'x.md:1', at: old } }),
          seed('h2', 'A', { handled: { where: 'x.md:2', at: old } }),
        ],
      },
    }),
  });
  await w.request('data.get', { id: 'A', full: true });
  await w.request('item.send', { id: 'A', item: { kind: 'comment', file: null, line: null, quote: null, text: 'new' } });
  const ids = inboxOf(w).map((i) => i.id);
  assert.ok(ids.includes('h2'));
  assert.ok(!ids.includes('h1'));
});

test('shot.read returns a data URL for a PNG under the shots folder, and refuses or limits the rest', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'cto-shots-'));
  try {
    await fs.mkdir(join(dir, 'ORD-1-1'));
    await fs.writeFile(join(dir, 'ORD-1-1', '1-1280.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await fs.writeFile(join(dir, 'big.png'), Buffer.alloc(SHOT_MAX + 1));
    await fs.writeFile(join(dir, 'note.txt'), 'x');
    reply = (c) => (isLookup(c) ? ok(notRepo) : ok(dash({ shotsDir: dir })));
    const w = await mountWorker(worker, { host: makeHost() });
    await w.request('data.get', { id: 'A', full: true });
    const good = (await w.request('shot.read', { id: 'A', path: 'ORD-1-1/1-1280.png' })) as { dataUrl: string };
    assert.ok(good.dataUrl.startsWith('data:image/png;base64,'));
    assert.deepEqual(await w.request('shot.read', { id: 'A', path: '../x.png' }), { error: 'refused', path: '../x.png' });
    assert.deepEqual(await w.request('shot.read', { id: 'A', path: join(dir, 'ORD-1-1', '1-1280.png') }).then((r) => (r as { error: string }).error), 'refused');
    assert.deepEqual(await w.request('shot.read', { id: 'A', path: 'note.txt' }), { error: 'refused', path: 'note.txt' });
    assert.deepEqual(await w.request('shot.read', { id: 'A', path: 'big.png' }), { error: 'too_large', path: 'big.png' });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('open refuses a file outside the repo and opens a repo file in the worktree', async () => {
  const w = await mountWorker(worker, { host: makeHost() });
  assert.deepEqual(await w.request('open', { id: 'A', file: '../x.md' }), { error: 'refused' });
  assert.equal(w.host.callsOf('editor.open').length, 0);
  assert.deepEqual(await w.request('open', { id: 'A', file: 'docs/cto_jev/INDEX.md' }), { ok: true });
  assert.deepEqual(w.host.callsOf('editor.open'), [{ workspaceId: 'A', path: 'docs/cto_jev/INDEX.md' }]);
});

test('open shows the worktree first, then opens the file in it', async () => {
  const order: string[] = [];
  const results = {
    'workspace.open': (p: { workspaceId: string }) => { order.push(`workspace ${p.workspaceId}`); return { opened: true }; },
    'editor.open': (p: { path: string }) => { order.push(`editor ${p.path}`); return { opened: true }; },
  };
  const w = await mountWorker(worker, { host: makeHost({ results }) });
  assert.deepEqual(await w.request('open', { id: 'B', file: 'docs/cto_jev/INDEX.md' }), { ok: true });
  assert.deepEqual(order, ['workspace B', 'editor docs/cto_jev/INDEX.md']);
});

test('focus passes the terminal to terminal.focus and reports whether it took', async () => {
  const w = await mountWorker(worker, { host: makeHost() });
  assert.deepEqual(await w.request('focus', { terminalId: 't1' }), { focused: true });
  assert.deepEqual(w.host.callsOf('terminal.focus'), [{ terminalId: 't1' }]);
});

test('shot.read refuses a worktree whose shots folder is not known yet', async () => {
  const w = await mountWorker(worker, { host: makeHost() });
  assert.deepEqual(await w.request('shot.read', { id: 'A', path: 'a.png' }), { error: 'refused', path: 'a.png' });
  assert.equal(calls.filter(isLookup).length, 0);
});

test('cto is never looked up through the cwd or a relative PATH entry', async () => {
  process.env.PATH = ['.', 'relative/bin'].join(delimiter);
  const w = await mountWorker(worker, { host: makeHost() });
  assert.deepEqual(await w.request('data.get', { id: 'A', full: true }), { error: 'cto_not_found', detail: 'Orca cannot find cto on PATH' });
  assert.equal(calls.length, 0);
  // Control: with an absolute entry that holds cto, the same worker finds it and runs it.
  process.env.PATH = [BIN, realPath ?? ''].join(delimiter);
  assert.equal(((await w.request('data.get', { id: 'A', full: true })) as Dashboard).schema, 1);
  assert.equal(calls.filter(isLookup).length, 1);
  assert.equal(calls.filter((c) => c.file === CTO.node).length, 1);
});

test('item.send refuses a file with a control character, and a line that is not a positive integer', async () => {
  const w = await mountWorker(worker, { host: makeHost({ agents: () => [agent('t1')] }) });
  const base = { kind: 'comment' as const, file: 'docs/cto_jev/features/a/SPEC.md', line: 12, quote: null, text: 'hi' };
  assert.deepEqual(await w.request('item.send', { id: 'A', item: { ...base, file: `docs/a${LF}b.md` } }), { error: 'refused' });
  assert.deepEqual(await w.request('item.send', { id: 'A', item: { ...base, file: `docs/a${ESC}.md` } }), { error: 'refused' });
  for (const line of [0, -1, 1.5]) {
    assert.deepEqual(await w.request('item.send', { id: 'A', item: { ...base, line } }), { error: 'refused' });
  }
  assert.equal(sendsOf(w).length, 0);
  assert.equal(inboxOf(w).length, 0);
  // Control: the same item with a clean file and line goes through.
  assert.deepEqual(await w.request('item.send', { id: 'A', item: base }), { ok: true, sent: true });
  assert.equal(sendsOf(w).length, 1);
});

test('control characters in the reply become spaces, so no key reaches the terminal', async () => {
  const w = await mountWorker(worker, { host: makeHost({ agents: () => [agent('t1')] }) });
  await w.request('item.send', { id: 'A', item: { kind: 'comment', file: null, line: null, quote: null, text: `a${LF}b${ESC}[31mc${ETX}d` } });
  assert.equal(sendsOf(w).length, 1);
  const text = sendsOf(w)[0].text;
  assert.ok(text.includes('→ 「a b [31mc d」'));
  assert.ok(!text.includes(LF) && !text.includes(ESC) && !text.includes(ETX));
});

test('a | in a file name is escaped in the message', async () => {
  const w = await mountWorker(worker, { host: makeHost({ agents: () => [agent('t1')] }) });
  await w.request('item.send', { id: 'A', item: { kind: 'comment', file: 'docs/cto_jev/a|b/SPEC.md', line: 4, quote: null, text: 'ok' } });
  assert.equal(sendsOf(w).length, 1);
  const text = sendsOf(w)[0].text;
  assert.ok(text.includes('docs/cto_jev/a／b/SPEC.md:4 → 「ok」'));
  assert.ok(!text.includes('a|b'));
});

test('a moved quote is reported in English for an English worktree', async () => {
  const repo = await tempRepo(['nothing here']);
  try {
    const w = await mountWorker(worker, { host: makeHost({ workspaces: [wt('A', { path: repo })], agents: () => [agent('t1')] }) });
    await w.request('data.get', { id: 'A', full: true });
    await w.request('item.send', {
      id: 'A', item: { kind: 'assumed', file: 'docs/cto_jev/features/a/SPEC.md', line: 12, quote: '- Assumed: X', text: 'ok' },
    });
    assert.equal(sendsOf(w).length, 1);
    const text = sendsOf(w)[0].text;
    assert.ok(text.includes('docs/cto_jev/features/a/SPEC.md (was line 12, moved; find it by context)'));
    assert.ok(!text.includes('（原本'));
    assert.ok(!text.includes('- Assumed: X'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('an agent that changes while the files are read gets nothing sent', async () => {
  const repo = await tempRepo(specLines(12));
  const item = { kind: 'assumed' as const, file: 'docs/cto_jev/features/a/SPEC.md', line: 12, quote: '- Assumed: X', text: 'ok' };
  try {
    // The first agents.list says done; the re-check right before sendText says working.
    let n = 0;
    const changed = await mountWorker(worker, {
      host: makeHost({ workspaces: [wt('A', { path: repo })], agents: () => [agent('t1', n++ === 0 ? 'done' : 'working')] }),
    });
    assert.deepEqual(await changed.request('item.send', { id: 'A', item }), { ok: true, sent: false });
    assert.equal(changed.host.callsOf('agents.list').length, 2);
    assert.equal(sendsOf(changed).length, 0);
    assert.equal(inboxOf(changed)[0].sentAt, null);

    // The same terminal, now with a new stateStartedAt (a new turn): also not sent.
    let m = 0;
    const newTurn = await mountWorker(worker, {
      host: makeHost({ workspaces: [wt('A', { path: repo })], agents: () => [agent('t1', 'done', { stateStartedAt: m++ === 0 ? 1 : 2 })] }),
    });
    assert.deepEqual(await newTurn.request('item.send', { id: 'A', item }), { ok: true, sent: false });
    assert.equal(sendsOf(newTurn).length, 0);

    // Control: the agent stays done on the same turn, so the text goes in.
    const steady = await mountWorker(worker, {
      host: makeHost({ workspaces: [wt('A', { path: repo })], agents: () => [agent('t1')] }),
    });
    assert.deepEqual(await steady.request('item.send', { id: 'A', item }), { ok: true, sent: true });
    assert.equal(steady.host.callsOf('agents.list').length, 2);
    assert.equal(sendsOf(steady).length, 1);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a quote is only looked for in a regular file of at most 1 MB', async () => {
  const repo = await tempRepo([]);
  try {
    const big = [...Array.from({ length: 4 }, (_, i) => `line ${i + 1}`), '- Assumed: X', ...Array.from({ length: 60_000 }, () => 'x'.repeat(20))];
    await fs.writeFile(join(repo, 'docs/cto_jev/features/a/SPEC.md'), big.join('\n'));
    const w = await mountWorker(worker, { host: makeHost({ workspaces: [wt('A', { path: repo })], agents: () => [agent('t1')] }) });
    reply = (c) => (isLookup(c) ? ok(notRepo) : ok(dash({ lang: 'zh-TW' })));
    await w.request('data.get', { id: 'A', full: true });
    const item = { kind: 'assumed' as const, file: 'docs/cto_jev/features/a/SPEC.md', line: 5, quote: '- Assumed: X', text: 'ok' };
    await w.request('item.send', { id: 'A', item });
    assert.equal(sendsOf(w).length, 1);
    assert.ok(sendsOf(w)[0].text.includes('已移動'));
    // Control: a small file with the same line is found at its line.
    await fs.writeFile(join(repo, 'docs/cto_jev/features/a/SPEC.md'), specLines(5).join('\n'));
    await w.request('item.send', { id: 'A', item });
    assert.equal(sendsOf(w).length, 2);
    assert.ok(sendsOf(w)[1].text.includes('docs/cto_jev/features/a/SPEC.md:5 →'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('shot.read refuses a link inside the shots folder that points outside it', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'cto-shots-'));
  const outside = await fs.mkdtemp(join(tmpdir(), 'cto-outside-'));
  try {
    await fs.mkdir(join(dir, 'ORD-1-1'));
    await fs.writeFile(join(dir, 'ORD-1-1', '1-1280.png'), Buffer.from([1, 2, 3]));
    await fs.writeFile(join(outside, 'secret.png'), Buffer.from([9, 9, 9]));
    await fs.symlink(outside, join(dir, 'link'), 'junction');
    reply = (c) => (isLookup(c) ? ok(notRepo) : ok(dash({ shotsDir: dir })));
    const w = await mountWorker(worker, { host: makeHost() });
    await w.request('data.get', { id: 'A', full: true });
    const inside = (await w.request('shot.read', { id: 'A', path: 'ORD-1-1/1-1280.png' })) as { dataUrl?: string };
    assert.ok(inside.dataUrl?.startsWith('data:image/png;base64,'));
    assert.deepEqual(await w.request('shot.read', { id: 'A', path: 'link/secret.png' }), { error: 'refused', path: 'link/secret.png' });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test('findCtoBin on Windows finds cto.exe, and prefers cto.cmd when both sit in one folder', async () => {
  const exeDir = mkdtempSync(join(tmpdir(), 'cto-exe-'));
  const bothDir = mkdtempSync(join(tmpdir(), 'cto-both-'));
  try {
    writeFileSync(join(exeDir, 'cto.exe'), '');
    writeFileSync(join(bothDir, 'cto.exe'), '');
    writeFileSync(join(bothDir, 'cto.cmd'), '');
    process.env.PATH = [exeDir, bothDir].join(delimiter);
    assert.equal(await worker.findCtoBin('win32'), join(exeDir, 'cto.exe'));
    process.env.PATH = [bothDir].join(delimiter);
    assert.equal(await worker.findCtoBin('win32'), join(bothDir, 'cto.cmd'));
    // Off Windows the name is plain cto, so a cto.exe alone is not found.
    process.env.PATH = [exeDir].join(delimiter);
    assert.equal(await worker.findCtoBin('linux'), undefined);
  } finally {
    await fs.rm(exeDir, { recursive: true, force: true });
    await fs.rm(bothDir, { recursive: true, force: true });
  }
});

test('a done event reads the language before it sends, so a zh-TW worktree is not sent in English after a restart', async () => {
  reply = (c) => (isLookup(c) ? ok(notRepo) : ok(dash({ lang: 'zh-TW' })));
  const w = await mountWorker(worker, { host: makeHost({ agents: () => [agent('t1')], storage: { inbox: [seed('c1', 'A')] } }) });
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.ok(runsOf('--pending').length > 0);
  assert.equal(sendsOf(w).length, 1);
  assert.ok(sendsOf(w)[0].text.includes('使用者在 plugin 上的回覆'));
});

test('a done event sends nothing while the language is unknown and cto cannot say it', async () => {
  reply = (c) => (isLookup(c) ? ok(notRepo) : ok('', 1));
  const w = await mountWorker(worker, { host: makeHost({ agents: () => [agent('t1')], storage: { inbox: [seed('c1', 'A')] } }) });
  await w.emit('agent.status.changed', agentEvent('A', 't1', 'done'));
  assert.ok(runsOf('--pending').length > 0);
  assert.equal(sendsOf(w).length, 0);
  assert.equal(inboxOf(w)[0].sentAt, null);
});

test('C1 controls and bidi overrides in a reply become spaces too', async () => {
  const w = await mountWorker(worker, { host: makeHost({ agents: () => [agent('t1')] }) });
  const c1 = String.fromCharCode(0x9b);
  const bidi = String.fromCharCode(0x202e);
  await w.request('item.send', { id: 'A', item: { kind: 'comment', file: null, line: null, quote: null, text: `a${c1}b${bidi}c` } });
  assert.equal(sendsOf(w).length, 1);
  assert.ok(sendsOf(w)[0].text.includes('→ 「a b c」'));
});

test('item.send refuses text or quote over 3,500 characters and an unknown kind', async () => {
  const w = await mountWorker(worker, { host: makeHost({ agents: () => [agent('t1')] }) });
  const base = { kind: 'comment' as const, file: null, line: null, quote: null, text: 'hi' };
  assert.deepEqual(await w.request('item.send', { id: 'A', item: { ...base, text: 'x'.repeat(3501) } }), { error: 'refused' });
  assert.deepEqual(await w.request('item.send', { id: 'A', item: { ...base, quote: 'q'.repeat(3501) } }), { error: 'refused' });
  assert.deepEqual(await w.request('item.send', { id: 'A', item: { ...base, kind: 'bogus' as never } }), { error: 'refused' });
  assert.equal(sendsOf(w).length, 0);
  assert.equal(inboxOf(w).length, 0);
  // Control: a text right at the limit is sent: with the cto header it still fits Orca's 4,096-character
  // terminal.sendText limit, so no accepted comment waits forever.
  assert.deepEqual(await w.request('item.send', { id: 'A', item: { ...base, text: 'x'.repeat(3500) } }), { ok: true, sent: true });
  assert.equal(sendsOf(w).length, 1);
});

test('a quote file that is a folder is not read, and the reply says the line moved', async () => {
  const repo = await tempRepo([]);
  try {
    const spec = join(repo, 'docs/cto_jev/features/a/SPEC.md');
    await fs.rm(spec);
    await fs.mkdir(spec);
    const w = await mountWorker(worker, { host: makeHost({ workspaces: [wt('A', { path: repo })], agents: () => [agent('t1')] }) });
    await w.request('item.send', { id: 'A', item: { kind: 'assumed', file: 'docs/cto_jev/features/a/SPEC.md', line: 5, quote: '- Assumed: X', text: 'ok' } });
    assert.equal(sendsOf(w).length, 1);
    assert.ok(sendsOf(w)[0].text.includes('moved'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('a successful sign posts signed to the panels; a refused one posts nothing', async () => {
  const signoff = [{ path: 'docs/cto_jev/features/a/CONCEPT.md', name: 'orders', status: 'draft', hash: 'h', text: '' }];
  reply = (c) => {
    if (isLookup(c)) return ok(notRepo);
    if (c.args.includes('sign')) return ok('', signCode);
    return ok(dash({ pending: { signoff, assumed: [], leftForUser: [], manual: [] } }));
  };
  let signCode = 0;
  const w = await mountWorker(worker, { host: makeHost() });
  assert.deepEqual(await w.request('sign', { id: 'A', path: 'docs/cto_jev/features/a/CONCEPT.md', hash: 'h' }), { ok: true });
  assert.equal(runsOf('sign').length, 1);
  assert.deepEqual(w.posts.map((p) => p.payload), [{ id: 'A' }]);
  signCode = 3;
  assert.equal((await w.request('sign', { id: 'A', path: 'docs/cto_jev/features/a/CONCEPT.md', hash: 'h' }) as { error?: string }).error, 'refused');
  assert.equal(runsOf('sign').length, 2);
  assert.equal(w.posts.length, 1);
});

// FIFOs exist on POSIX only (mkfifo). Before the O_NONBLOCK open, this send hung on the open forever.
test('a quote file that is a FIFO is refused without blocking the send', async () => {
  if (WIN) return;
  const repo = await tempRepo([]);
  try {
    const spec = join(repo, 'docs/cto_jev/features/a/SPEC.md');
    await fs.rm(spec);
    execFileSync('mkfifo', [spec]);
    const w = await mountWorker(worker, { host: makeHost({ workspaces: [wt('A', { path: repo })], agents: () => [agent('t1')] }) });
    await w.request('item.send', { id: 'A', item: { kind: 'assumed', file: 'docs/cto_jev/features/a/SPEC.md', line: 5, quote: '- Assumed: X', text: 'ok' } });
    assert.equal(sendsOf(w).length, 1);
    assert.ok(sendsOf(w)[0].text.includes('moved'));
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
