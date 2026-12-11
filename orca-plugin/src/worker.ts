// The cto plugin's worker: runs cto for the panel and the editor, sends the user's replies to the agent, keeps the inbox.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path';
import type { OrcaWorkerApi, PluginEvents } from 'orca/worker';
import type {
  Dashboard, DataGetOutput, DashboardPending, Handled, InboxItem, InboxKind, ItemDraft, Lang, Worktree,
} from './protocol';

const CTO_TIMEOUT_MS = 20_000;
const MAX_PROCS = 4;
// Bytes of `cto dashboard --json`. The handler answer is capped at 1 MiB, and a 700 KB PNG becomes about 933 KB of base64.
const MAX_OUTPUT = 900_000;
const MAX_SHOT = 700 * 1024;
const HANDLED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const INBOX = 'inbox';
const SIGN_PATH = /^docs\/cto_jev\/(PRODUCT|ARCHITECTURE|UX)\.md$|^docs\/cto_jev\/features\/[A-Za-z0-9._-]+\/CONCEPT\.md$/;
const ID_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';
// Bounded, so the task id cannot push a manual message over SEND_MAX.
const TASK_ID = /^[\w.-]{1,64}$/;
const KINDS = new Set<InboxKind>(['comment', 'assumed', 'leftForUser', 'manual']);
// Text and quote sent from the panel or the editor are capped: a terminal line this long is not a reply.
// Orca's terminal.sendText takes at most 4,096 characters; the cto header and tail need the rest.
const MAX_TEXT = 3_500;
// The most terminal.sendText takes in one call.
const SEND_MAX = 4_096;

export type RunResult = { code: number | null; stdout: string; tooLarge: boolean; timedOut: boolean };
export type Runner = (file: string, args: string[], opts: { cwd: string; shell: boolean }) => Promise<RunResult>;

// Tests swap `runner.run` for a stub. The real one uses no shell except for the one-time lookup of cto.
export const runner: { run: Runner } = {
  run: (file, args, opts) => new Promise((resolve) => {
    execFile(file, args, { cwd: opts.cwd, shell: opts.shell, timeout: CTO_TIMEOUT_MS, maxBuffer: 1_000_000, windowsHide: true }, (err, stdout) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
      resolve({
        code: e === null ? 0 : typeof e.code === 'number' ? e.code : null,
        stdout: String(stdout),
        tooLarge: e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        timedOut: e !== null && e.killed === true && typeof e.code !== 'number',
      });
    });
  }),
};

type Cto = { node: string; entry: string };
type Known = { lang?: Lang; pending?: DashboardPending; shotsDir?: string };
type Agent = { terminalId: string | null; title: string | null; state: string; stateStartedAt: number };

// Caps the number of cto processes running at once; the rest wait their turn.
function limiter(max: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    while (running >= max) await new Promise<void>((wake) => waiting.push(wake));
    running++;
    try { return await fn(); } finally { running--; waiting.shift()?.(); }
  };
}

// Input from the panel is untrusted: a file must stay inside the repo and not climb out with `..`.
const relativeInside = (f: string) => f !== '' && !isAbsolute(f) && !/^[A-Za-z]:/.test(f) && !f.split(/[\\/]/).includes('..');
const newId = () => 'c' + Array.from(randomBytes(8), (b) => ID_CHARS[b % ID_CHARS.length]).join('');
// C0 controls, DEL, C1 controls, U+2028/2029, bidi overrides and isolates. Built from char codes: a typed \u escape can come out as the literal character.
const CONTROL_CLASS = [[0, 0x1f], [0x7f, 0x9f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2066, 0x2069]]
  .map(([a, b]) => `${String.fromCharCode(a)}-${String.fromCharCode(b)}`).join('');
const CONTROL_ONE = new RegExp(`[${CONTROL_CLASS}]`);
const CONTROL_ALL = new RegExp(`[${CONTROL_CLASS}]`, 'g');
// The text goes into one terminal line: a control key (Enter, Tab, ESC, Ctrl-C) would act in the terminal, and 「」| are the message's own delimiters.
const clean = (s: string) => s.replace(CONTROL_ALL, ' ').replace(/[「」]/g, '"').replace(/\|/g, '／');
// Files the worker reads to place a reply: a regular file of at most `max` bytes; anything else is null.
const MAX_NOTE_FILE = 1_000_000;
async function readBounded(path: string, max: number): Promise<Buffer | null> {
  // O_NONBLOCK: a FIFO would block a plain open until a writer appears; the fstat below then refuses it.
  const h = await fs.open(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK).catch(() => null);
  if (!h) return null;
  try {
    const st = await h.stat();
    if (!st.isFile() || st.size > max) return null;
    const buf = Buffer.alloc(max + 1);
    const { bytesRead } = await h.read(buf, 0, max + 1, 0);
    return bytesRead > max ? null : buf.subarray(0, bytesRead);
  } finally { await h.close(); }
}
// The first cto on PATH, from absolute PATH entries only: a bare name or a relative entry would search the cwd first.
// Windows: the npm shim cto.cmd and a standalone cto.exe (bun, volta) both count, in PATH order.
export async function findCtoBin(platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  const names = platform === 'win32' ? ['cto.cmd', 'cto.exe'] : ['cto'];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    for (const name of names) {
      const p = join(dir, name);
      if (await fs.stat(p).then((s) => s.isFile(), () => false)) return p;
    }
  }
  return undefined;
}

export default function activate(orca: OrcaWorkerApi): void {
  const known = new Map<string, Known>();
  const limit = limiter(MAX_PROCS);
  let ctoLookup: Promise<Cto | undefined> | undefined;
  let inboxChain: Promise<void> = Promise.resolve();
  let sendChain: Promise<unknown> = Promise.resolve();

  const runCto = (file: string, args: string[], cwd: string, shell = false) =>
    limit(() => runner.run(file, args, { cwd, shell }));

  // Looked up once. The absolute file runs in its own folder, so the npm shim finds its own node.exe. A failed lookup is retried.
  const lookupCto = async (): Promise<Cto | undefined> => {
    const bin = await findCtoBin();
    if (!bin) return undefined;
    // Only the .cmd shim needs cmd.exe; the path is absolute and quoted, so cmd never searches the cwd. A .exe runs directly.
    const shell = process.platform === 'win32' && bin.endsWith('.cmd');
    const r = await runCto(shell ? `"${bin}"` : bin, ['dashboard', '--json'], dirname(bin), shell);
    if (r.code !== 0) return undefined;
    try {
      const j = JSON.parse(r.stdout) as { node?: unknown; entry?: unknown };
      return typeof j.node === 'string' && typeof j.entry === 'string' ? { node: j.node, entry: j.entry } : undefined;
    } catch { return undefined; }
  };
  const findCto = () => (ctoLookup ??= lookupCto().then((c) => { if (!c) ctoLookup = undefined; return c; }));

  const listWorktrees = async (): Promise<Worktree[]> => {
    const { workspaces } = await orca.host.call('workspace.list', { includeStatus: true });
    return workspaces
      .filter((w) => w.kind === 'worktree' && w.hostId === 'local' && !w.path.startsWith('\\\\wsl.localhost\\') && !w.path.startsWith('\\\\wsl$\\'))
      .map((w) => ({ id: w.id, name: w.name, branch: w.branch, path: w.path, state: w.status?.state ?? 'inactive' }));
  };
  const worktreeById = async (id: string) => (await listWorktrees()).find((w) => w.id === id);

  const readDashboard = async (wt: Worktree, full: boolean): Promise<DataGetOutput> => {
    const c = await findCto();
    if (!c) return { error: 'cto_not_found', detail: 'Orca cannot find cto on PATH' };
    const r = await runCto(c.node, [c.entry, 'dashboard', '--json', ...(full ? [] : ['--pending'])], wt.path);
    if (r.tooLarge || Buffer.byteLength(r.stdout) > MAX_OUTPUT) return { error: 'too_large', detail: wt.name };
    if (r.code !== 0) return { error: 'failed', detail: r.timedOut ? 'cto timed out' : `cto exited with ${r.code}` };
    let json: Dashboard;
    try { json = JSON.parse(r.stdout) as Dashboard; } catch { return { error: 'failed', detail: 'cto printed no JSON' }; }
    const prev = known.get(wt.id);
    known.set(wt.id, { lang: json.lang ?? prev?.lang, pending: json.pending, shotsDir: json.shotsDir ?? prev?.shotsDir });
    await markHandled(json.handled ?? []);
    return json;
  };

  // Writes are one at a time: each reads the inbox, applies `fn`, prunes, and writes only if something changed.
  const mutateInbox = (fn: (items: InboxItem[]) => boolean): Promise<void> => {
    const next = inboxChain.then(async () => {
      const items = ((await orca.storage.get(INBOX)) as InboxItem[] | null) ?? [];
      const changed = fn(items);
      const kept = items.filter((it) => !prunable(it));
      if (changed || kept.length !== items.length) await orca.storage.set(INBOX, kept);
    });
    inboxChain = next.catch(() => undefined);
    return next;
  };
  const readInbox = async (): Promise<InboxItem[]> => ((await orca.storage.get(INBOX)) as InboxItem[] | null) ?? [];

  // A handled item goes after 30 days, unless its line is still in the pending list. Unknown pending (no read since start): kept.
  const prunable = (it: InboxItem) => it.handled !== null && Date.now() - Date.parse(it.handled.at) > HANDLED_KEEP_MS && !stillPending(it);
  const stillPending = (it: InboxItem): boolean => {
    const p = known.get(it.workspace)?.pending;
    if (!p) return true;
    const rows = [
      ...p.assumed.map((x) => ({ file: x.file, line: x.line, text: x.text })),
      ...p.leftForUser.map((x) => ({ file: x.file, line: x.line, text: x.text })),
      ...p.manual.map((m) => ({ file: m.file, line: m.line, text: null })),
    ];
    return rows.some((x) => x.file === it.file && (x.line === it.line || (x.text !== null && x.text === it.quote)));
  };

  const markHandled = (handled: Handled[]) => mutateInbox((items) => {
    let changed = false;
    for (const it of items) {
      const h = handled.find((x) => x.id === it.id);
      if (h && it.handled === null) { it.handled = { where: h.where, at: h.at }; changed = true; }
    }
    return changed;
  });

  const addItem = async (workspace: string, draft: ItemDraft): Promise<InboxItem> => {
    const item: InboxItem = {
      id: newId(), workspace, kind: draft.kind, file: draft.file, line: draft.line, quote: draft.quote, text: draft.text,
      createdAt: Date.now(), sentAt: null, terminalId: null, terminalTitle: null, handled: null,
    };
    await mutateInbox((items) => { items.push(item); return true; });
    return item;
  };

  // Where the agent should look: `file:line` of the quoted line, nearest to the original line; or the moved notice.
  const placeOf = async (wt: Worktree, it: InboxItem, lang: Lang): Promise<string | null> => {
    if (it.file === null) return null;
    if (it.line === null) return it.file;
    if (it.quote === null) return `${it.file}:${it.line}`;
    const quote = it.quote.replace(/\r$/, '');
    const buf = await readBounded(join(wt.path, it.file), MAX_NOTE_FILE);
    const hits = buf === null ? [] : buf.toString('utf8').split('\n').flatMap((l, i) => (l.replace(/\r$/, '') === quote ? [i + 1] : []));
    if (hits.length === 0) {
      return lang === 'en'
        ? `${it.file} (was line ${it.line}, moved; find it by context)`
        : `${it.file}（原本第 ${it.line} 行，已移動，請依上下文找）`;
    }
    const best = hits.reduce((a, b) => (Math.abs(b - it.line!) < Math.abs(a - it.line!) ? b : a));
    return `${it.file}:${best}`;
  };

  const messageFor = async (wt: Worktree, lang: Lang, items: InboxItem[]): Promise<string> => {
    const parts = await Promise.all(items.map(async (it) => {
      const at = await placeOf(wt, it, lang);
      return `${it.id}${at === null ? '' : ` ${clean(at)}`} → 「${clean(it.text)}」`;
    }));
    const head = lang === 'en' ? '[cto dashboard] The user replied in the plugin:' : '[cto dashboard] 使用者在 plugin 上的回覆：';
    const tail = lang === 'en'
      ? ' Read the line each item points to, write the reply back into the md (an Assumed line becomes the decided rule with "(asked, date)" at its end; a sign-off doc goes back to draft, then Review:), then run cto dashboard done <id> <file:line> for each item.'
      : ' 請讀上面每一項指的那一行，把回覆寫回 md（Assumed 行改成決定後的規則，結尾加 (asked, 日期)；簽核文件先改回 draft，改完走 Review:），然後對每一項執行 cto dashboard done <id> <file:line>。';
    return `${head} ${parts.join(' | ')}${tail}`;
  };

  // Sends the unsent items of one worktree to its agent when that agent is `done`. Returns the ids sent.
  const doSend = async (ws: string, eventTerminal?: string): Promise<string[]> => {
    const wt = await worktreeById(ws);
    if (!wt) return [];
    let agents: Agent[];
    try { agents = (await orca.host.call('agents.list', { workspaceId: ws })).agents; } catch { return []; }
    const done = agents.flatMap((a) => (a.state === 'done' && a.terminalId ? [{ ...a, terminalId: a.terminalId }] : []));
    if (eventTerminal !== undefined && !done.some((a) => a.terminalId === eventTerminal)) return [];
    const target = [...done].sort((a, b) => b.stateStartedAt - a.stateStartedAt)[0];
    if (!target) return [];
    const unsent = (await readInbox()).filter((it) => it.workspace === ws && it.sentAt === null);
    if (unsent.length === 0) return [];
    // After an Orca restart nothing is known yet: read the language first, and send nothing in English to a zh-TW worktree.
    if (known.get(wt.id)?.lang === undefined) await readDashboard(wt, false);
    const lang = known.get(wt.id)?.lang;
    if (lang === undefined) return [];
    // One message must fit terminal.sendText: take items in order while it does; the rest go on the agent's next `done`.
    const batch: InboxItem[] = [];
    let text = '';
    for (const it of unsent) {
      const next = await messageFor(wt, lang, [...batch, it]);
      if (next.length > SEND_MAX && batch.length > 0) break;
      batch.push(it);
      text = next;
    }
    // Reading the files took time: the same terminal must still be done in the same turn right before the text goes in.
    let now: Agent[];
    try { now = (await orca.host.call('agents.list', { workspaceId: ws })).agents; } catch { return []; }
    if (!now.some((a) => a.terminalId === target.terminalId && a.state === 'done' && a.stateStartedAt === target.stateStartedAt)) return [];
    const { accepted } = await orca.host.call('terminal.sendText', { terminalId: target.terminalId, text, enter: true });
    if (!accepted) return [];
    const ids = batch.map((it) => it.id);
    const title = target.title ?? target.terminalId;
    await mutateInbox((items) => {
      for (const it of items) {
        if (ids.includes(it.id) && it.sentAt === null) { it.sentAt = Date.now(); it.terminalId = target.terminalId; it.terminalTitle = title; }
      }
      return true;
    });
    return ids;
  };
  // One send at a time, so two `done` events cannot both send the same items.
  const sendPending = (ws: string, eventTerminal?: string): Promise<string[]> => {
    const run = sendChain.then(() => doSend(ws, eventTerminal)).catch((e) => { orca.log(`send failed: ${String(e)}`); return [] as string[]; });
    sendChain = run;
    return run;
  };

  orca.events.on('agent.status.changed', async (e: PluginEvents['agent.status.changed']) => {
    const state = e.mainAgent?.state ?? e.state;
    if (state === 'done' && e.terminalId && e.workspaceListId) await sendPending(e.workspaceListId, e.terminalId);
  });
  orca.events.on('workspace.removed', (e: PluginEvents['workspace.removed']) => {
    const ws = e.workspaceListId;
    if (!ws) return;
    return mutateInbox((items) => {
      const before = items.length;
      for (let i = items.length - 1; i >= 0; i--) if (items[i].workspace === ws && items[i].sentAt === null) items.splice(i, 1);
      return before !== items.length;
    });
  });

  orca.panels.handle('worktrees', async () => ({ worktrees: await listWorktrees() }));

  orca.panels.handle('data.get', async ({ id, full }) => {
    const wt = await worktreeById(id);
    if (!wt) return { error: 'failed', detail: 'unknown worktree' };
    return readDashboard(wt, full);
  });

  orca.panels.handle('sign', async ({ id, path, hash }) => {
    const wt = await worktreeById(id);
    if (!wt || !SIGN_PATH.test(path)) return { error: 'refused', detail: 'not a sign-off doc' };
    const offered = () => known.get(wt.id)?.pending?.signoff.some((s) => s.path === path) ?? false;
    if (!offered()) await readDashboard(wt, true);
    if (!offered()) return { error: 'refused', detail: 'not waiting for sign-off in this worktree' };
    const c = await findCto();
    if (!c) return { error: 'failed', detail: 'cto not found' };
    const r = await runCto(c.node, [c.entry, 'dashboard', 'sign', path, hash], wt.path);
    if (r.code === 0) {
      orca.panels.post('signed', { id: wt.id });
      return { ok: true };
    }
    if (r.code === 2) return { error: 'changed', detail: 'the doc changed since it was read' };
    if (r.code === 3 || r.code === 4) return { error: 'refused', detail: `cto refused the sign (exit ${r.code})` };
    return { error: 'failed', detail: r.timedOut ? 'cto timed out' : `cto exited with ${r.code}` };
  });

  orca.panels.handle('item.send', async ({ id, item }) => {
    const wt = await worktreeById(id);
    const text = item.text.trim();
    // A file or line reaches the terminal, so both are checked here: no control characters, and a line is a positive integer.
    const fileOk = item.file === null || (relativeInside(item.file) && !CONTROL_ONE.test(item.file));
    const lineOk = item.line === null || (Number.isInteger(item.line) && item.line > 0);
    // quote is a string or null: anything else would break every later send of this worktree.
    const quoteOk = item.quote === null || typeof item.quote === 'string';
    // The file is sent with the text, so both count: a long path must not push one message over SEND_MAX and block the queue.
    const sizeOk = text.length + (typeof item.file === 'string' ? item.file.length : 0) <= MAX_TEXT && (item.quote ?? '').length <= MAX_TEXT;
    if (!wt || text === '' || !KINDS.has(item.kind) || !quoteOk || !sizeOk || !fileOk || !lineOk) return { error: 'refused' };
    const added = await addItem(wt.id, { ...item, text });
    const sent = await sendPending(wt.id);
    return { ok: true, sent: sent.includes(added.id) };
  });

  orca.panels.handle('manual', async ({ id, taskId, ok, text }) => {
    const wt = await worktreeById(id);
    const note = (text ?? '').trim();
    if (!wt || !TASK_ID.test(taskId) || (!ok && note === '') || note.length > MAX_TEXT) return { error: 'refused' };
    const lang = known.get(wt.id)?.lang ?? 'en';
    const message = ok
      ? (lang === 'en' ? `${taskId} manual confirmed` : `${taskId} manual 已確認`)
      : (lang === 'en' ? `${taskId} manual has a problem: ${note}` : `${taskId} manual 有問題：${note}`);
    const task = known.get(wt.id)?.pending?.manual.find((m) => m.id === taskId);
    const added = await addItem(wt.id, { kind: 'manual', file: task?.file ?? null, line: task?.line ?? null, quote: null, text: message });
    const sent = await sendPending(wt.id);
    return { ok: true, sent: sent.includes(added.id) };
  });

  orca.panels.handle('shot.read', async ({ id, path }) => {
    const wt = await worktreeById(id);
    const dir = wt ? known.get(wt.id)?.shotsDir : undefined;
    if (!dir || !relativeInside(path) || !path.endsWith('.png')) return { error: 'refused', path };
    let real: string;
    let root: string;
    try {
      real = await fs.realpath(join(dir, path));
      root = await fs.realpath(dir);
    } catch { return { error: 'refused', path }; }
    if (!real.startsWith(root + sep)) return { error: 'refused', path };
    // One handle: the size is checked on it, then at most MAX_SHOT+1 bytes are read from the same file.
    const h = await fs.open(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK).catch(() => null);
    if (!h) return { error: 'refused', path };
    try {
      const st = await h.stat();
      if (!st.isFile()) return { error: 'refused', path };
      if (st.size > MAX_SHOT) return { error: 'too_large', path };
      const buf = Buffer.alloc(MAX_SHOT + 1);
      const { bytesRead } = await h.read(buf, 0, MAX_SHOT + 1, 0);
      if (bytesRead > MAX_SHOT) return { error: 'too_large', path };
      return { dataUrl: `data:image/png;base64,${buf.subarray(0, bytesRead).toString('base64')}` };
    } finally { await h.close(); }
  });

  orca.panels.handle('open', async ({ id, file }) => {
    const wt = await worktreeById(id);
    if (!wt || !relativeInside(file)) return { error: 'refused' };
    try {
      // editor.open adds the tab inside that worktree without showing it; a sign-off is often in another worktree.
      await orca.host.call('workspace.open', { workspaceId: wt.id });
      await orca.host.call('editor.open', { workspaceId: wt.id, path: file });
      return { ok: true };
    } catch { return { error: 'failed' }; }
  });

  orca.panels.handle('focus', async ({ terminalId }) => {
    try { return { focused: (await orca.host.call('terminal.focus', { terminalId })).focused }; }
    catch { return { focused: false }; }
  });
}
