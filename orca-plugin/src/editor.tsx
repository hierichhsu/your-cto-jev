// The full-page view: a custom editor frame that shows one worktree's cto dashboard. It has no file access; the worker reads
// the data, and Approve is the only write (the worker runs `cto dashboard sign`). Comments go through `item.send`.
import type {
  DataGetOutput, Dashboard, Doc, FeatureView, Found, ItemDraft, Lang, ItemSendOutput, ShotReadOutput, SignOutput, SignoffSummary, TaskView, Worktree, WorktreesOutput,
} from './protocol';
import { REPLIES, answeredLines } from './protocol';

// Agent events carry workspaceListId; workspace events carry the id under context.workspaceId.
type FramePayload = { workspaceListId?: string; context?: { workspaceId?: string } };

// The frame API the editor uses. Typed here so the module needs no generated Orca types to run under Node tests.
export type Frame = {
  locale: string;
  plugin: { request<T = unknown>(name: string, input: unknown): Promise<T> };
  host: { call(method: string, params: unknown): Promise<unknown> };
  // Optional in the frame API: a frame without it cannot open links, and the Storybook button says so.
  shell?: { openExternal(url: string): unknown };
  on(event: string, handler: (payload: FramePayload) => unknown): unknown;
  document: {
    session<T>(o: {
      decode: (c: { kind: string; text?: string }) => T
      encode: (v: T) => { kind: 'text'; text: string }
    }): Promise<{ value: T; onReplace(fn: (v: T) => void): void }>
  };
};

const TXT = {
  en: {
    tabs: ['Waiting on you', 'Features', 'Page map', 'Components', 'Product', 'Architecture', 'Screenshots'],
    pending: 'Waiting on sign-off', signNote: 'You sign the version on screen', approve: 'Approve', concept: 'Concept',
    showAll: 'Show all', collapse: 'Collapse', nothing: 'Nothing waiting on you',
    since: 'Since the last sign-off', same: 'Same text as the last sign-off', noPrevious: 'No earlier sign-off to compare',
    change: { added: 'Added', changed: 'Changed', removed: 'Removed' }, assumedCount: (n: number) => `Assumed (${n})`, noAssumed: 'No Assumed lines',
    confirm: 'Confirm', problem: 'Problem…', correct: 'Correct', wrong: 'Wrong…', allCorrect: 'All correct',
    fix: 'Fix it', leave: 'Leave it', sent: 'Sent: ',
    tiles: ['Sign-off', 'Checks', 'Assumed', 'Decide'],
    status: { done: 'Done', active: 'Active', planned: 'Planned' },
    storybook: 'Storybook', noShell: 'Orca cannot open links from this frame', refresh: 'Refresh', retry: 'Retry',
    loading: 'Loading…', notCto: "This is not cto's INDEX.md", noDocs: 'This worktree has no docs/cto_jev/',
    notFound: 'Orca cannot find cto on PATH', tooLarge: 'Too much data', failed: 'cto could not read this worktree',
    worktreesFailed: 'Could not list worktrees',
    signed: 'Signed', changed: 'The doc changed since it was read; read it again', refused: 'cto refused the sign',
    signFailed: 'cto could not sign',
    version: 'cto and the plugin versions differ; update both',
    shotTooLarge: (path: string) => `Screenshot too large, path: ${path}`,
    shotFailed: (path: string) => `Could not read screenshot: ${path}`,
    missingDoc: 'No such doc',
    comment: 'Comment', send: 'Send', noteSent: 'Sent to the agent',
    noteWaiting: 'Saved; waiting for the agent to finish its turn', noteRefused: 'Not sent: unknown worktree, or the text is empty',
    noteFailed: 'Not sent',
    usedBy: 'used by', plannedBy: 'planned by', shots: 'Screenshots',
  },
  'zh-TW': {
    tabs: ['待你處理', 'Features', '頁面地圖', '元件', 'Product', 'Architecture', '截圖'],
    pending: '待簽核', signNote: '你簽的是畫面上這一版', approve: 'Approve', concept: 'CONCEPT 內容',
    showAll: '展開全文', collapse: '收合', nothing: '沒有待你處理的事',
    since: '和上次簽核的版本比', same: '內容和上次簽核的一樣', noPrevious: '沒有上一版可比',
    change: { added: '新增', changed: '改了', removed: '刪了' }, assumedCount: (n: number) => `Assumed（${n}）`, noAssumed: '沒有 Assumed',
    confirm: '確認', problem: '有問題…', correct: '對', wrong: '不對…', allCorrect: '全部對',
    fix: '要修', leave: '不用修', sent: '已送出：',
    tiles: ['待簽核', '待確認', '假設', '待決定'],
    status: { done: '完成', active: '進行中', planned: '規劃中' },
    storybook: 'Storybook', noShell: 'Orca 無法從這個畫面開啟連結', refresh: '重新整理', retry: '重試',
    loading: '讀取中…', notCto: '這不是 cto 的 INDEX.md', noDocs: '這個 worktree 沒有 docs/cto_jev/',
    notFound: 'Orca 找不到 cto，請確認 cto 在 PATH 上', tooLarge: '資料太大', failed: 'cto 讀取失敗',
    worktreesFailed: '讀取工作樹失敗',
    signed: '已簽核', changed: '文件改過了，請重看', refused: 'cto 拒絕簽核',
    signFailed: 'cto 無法簽核',
    version: 'cto 和 plugin 版本不符，請更新',
    shotTooLarge: (path: string) => `截圖太大，路徑：${path}`,
    shotFailed: (path: string) => `截圖讀取失敗：${path}`,
    missingDoc: '沒有這份文件',
    comment: '留言', send: '送出', noteSent: '已送到 agent',
    noteWaiting: '已存下，等 agent 做完這一輪再送', noteRefused: '沒有送出：worktree 不存在，或內容是空的',
    noteFailed: '沒有送出',
    usedBy: '使用於', plannedBy: '預計用於', shots: '截圖',
  },
};

// Every colour and border comes from the Orca theme variables; the frame gets them from the active theme.
const CSS = `
.cto{display:grid;gap:12px;color:var(--orca-foreground)}
.bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.grow{flex:1}
.muted{color:var(--orca-muted-foreground)}
.notice{color:var(--orca-muted-foreground);padding:4px 0}
.error{color:var(--orca-destructive)}
button,select,input{font:inherit;font-size:12px;color:var(--orca-secondary-foreground);background:var(--orca-secondary);border:1px solid var(--orca-input);border-radius:var(--orca-radius);padding:4px 10px}
button{cursor:pointer}
button:hover{background:var(--orca-accent);color:var(--orca-accent-foreground)}
button:disabled{opacity:.5;cursor:default}
button.primary{background:var(--orca-primary);color:var(--orca-primary-foreground);border-color:var(--orca-primary);font-weight:600}
select{min-width:260px}
input{min-width:220px;color:var(--orca-foreground);background:var(--orca-background)}
select:focus-visible,input:focus-visible,button:focus-visible{outline:2px solid var(--orca-ring);outline-offset:1px}
code{font-family:var(--orca-font-mono);font-size:11px;background:var(--orca-muted);border-radius:4px;padding:0 4px}
.chip{font-size:11px;padding:1px 8px;border:1px solid var(--orca-border);border-radius:999px;color:var(--orca-muted-foreground);white-space:nowrap}
.todo{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
.tile{display:flex;align-items:baseline;gap:8px;background:var(--orca-card);color:var(--orca-card-foreground);border:1px solid var(--orca-border);border-radius:var(--orca-radius);padding:10px 12px}
button.tile{font-size:13px;text-align:left;cursor:pointer}
button.tile:hover:not(:disabled){background:var(--orca-accent);color:var(--orca-accent-foreground)}
.tile b{font-size:20px}
.act{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.group-head{display:flex;align-items:center;gap:8px;margin-top:6px;font-size:12px}
.tile span{color:var(--orca-muted-foreground)}
.pending{display:grid;gap:8px}
.pending h2{font-size:14px;margin:0}
.sign{background:var(--orca-card);color:var(--orca-card-foreground);border:1px solid var(--orca-border);border-radius:var(--orca-radius);overflow:hidden}
.sign-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;padding:8px 12px;border-bottom:1px solid var(--orca-border)}
.sign-foot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;border-top:1px solid var(--orca-border);background:var(--orca-muted)}
.doc{overflow-wrap:anywhere;padding:10px 16px 12px;line-height:1.6}
.doc>:first-child{margin-top:0}
.doc.folded{display:none}
.summary{display:grid;gap:2px;padding:10px 16px;overflow-wrap:anywhere;line-height:1.5}
.summary b{margin-top:6px}
.summary b:first-child{margin-top:0}
.summary .line{padding-left:12px;color:var(--orca-muted-foreground)}
.expand{display:block;margin:0 16px 10px;background:transparent;border:0;padding:2px 0;color:var(--orca-primary)}
.expand:hover{background:transparent;color:var(--orca-foreground)}
.doc h2,.doc h3,.doc h4{font-weight:600;line-height:1.35}
.doc h2{font-size:16px;margin:18px 0 6px}
.doc h3{font-size:14px;margin:16px 0 4px;padding-top:12px;border-top:1px solid var(--orca-border)}
.doc>h3:first-child{padding-top:0;border-top:0}
.doc h4{font-size:13px;margin:12px 0 2px;color:var(--orca-muted-foreground)}
ul,ol{margin:4px 0;padding-left:20px}
li{margin:2px 0}
.empty{color:var(--orca-muted-foreground);font-style:italic}
.table-wrap{overflow-x:auto;margin:6px 0}
table{border-collapse:collapse;font-size:12px;line-height:1.45}
th,td{border:1px solid var(--orca-border);padding:4px 8px;text-align:left;vertical-align:top}
th{background:var(--orca-muted);font-weight:600;white-space:nowrap}
pre{font:inherit;margin:6px 0;white-space:pre-wrap;overflow-wrap:anywhere}
.tabs{display:flex;gap:2px;border-bottom:1px solid var(--orca-border)}
.tabs button{background:transparent;border:0;border-bottom:2px solid transparent;border-radius:0;color:var(--orca-muted-foreground);padding:8px 12px}
.tabs button:hover{background:transparent;color:var(--orca-foreground)}
.tabs button.on{color:var(--orca-foreground);border-bottom-color:var(--orca-primary)}
.panel{display:grid;gap:8px}
.sec{display:grid;gap:4px}
.sec-head{display:flex;align-items:center;gap:8px}
.sec-head h4{margin:0}
.cmt{opacity:0}
.sec:hover .cmt,.sec:focus-within .cmt,.cmt.on{opacity:1}
.card{display:grid;gap:6px;background:var(--orca-card);color:var(--orca-card-foreground);border:1px solid var(--orca-border);border-radius:var(--orca-radius);padding:10px 14px}
.card-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.card-head b{font-size:14px}
.prog{flex:0 0 120px;height:5px;background:var(--orca-muted);border-radius:3px;overflow:hidden}
.prog span{display:block;height:100%;background:var(--orca-primary)}
.task{display:flex;gap:8px;font-size:12px;min-width:0}
.task-id{flex:0 0 70px;font-family:var(--orca-font-mono);color:var(--orca-muted-foreground)}
.task-text{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
`;

// The INDEX.md cto generates starts with this comment; any other file is not cto's index.
const isCtoIndex = (text: string) => text.includes('<!-- Generated by cto.');
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const make = (tag: string, text = '', k = '', cls = ''): HTMLElement => {
  const n = document.createElement(tag);
  n.textContent = text;
  if (k !== '') n.setAttribute('data-k', k);
  if (cls !== '') n.setAttribute('class', cls);
  return n;
};
// Long lines wrap, so the frame never scrolls sideways.
const pre = (text: string): HTMLElement => {
  const p = make('pre', text);
  p.setAttribute('style', 'white-space:pre-wrap;overflow-wrap:anywhere');
  return p;
};
// Text becomes DOM nodes with textContent only; `code` and **bold** are the only inline marks. Odd pieces of the split are the marks.
const inline = (text: string, parent: HTMLElement): HTMLElement => {
  text.split(/(`[^`]+`|\*\*[^*]+\*\*)/).forEach((piece, i) => {
    if (piece === '') return;
    if (i % 2 === 0) parent.append(make('span', piece));
    else if (piece.startsWith('`')) parent.append(make('code', piece.slice(1, -1)));
    else parent.append(make('strong', piece.slice(2, -2)));
  });
  return parent;
};
// A table row's cells; the outer pipes are optional. A pipe inside `code` or written `\|` stays in its cell.
const cells = (line: string): string[] => {
  const out: string[] = [];
  let cur = '';
  let code = false;
  const s = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    // A backtick with no closing one is a plain character, as in GFM.
    if (c === '`' && (code || s.includes('`', i + 1))) code = !code;
    if (c === '|' && !code) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  out.push(cur.trim());
  return out;
};
// A paragraph that only says the section is not filled in yet.
const PLACEHOLDER = /^(?:unknown|TBD|待定)$/i;
// `#` to `###` become h2 to h4 (the card title is the h1 level), `- ` and `1. ` lines lists, `|` lines a table,
// each other line a paragraph. `Status:` is cto's metadata; the card head already shows the status.
// `dropTitle`: a sign-off card names the doc in its head, so the doc's own leading `#` title is not drawn again.
const markdown = (text: string, dropTitle = false): HTMLElement[] => {
  const out: HTMLElement[] = [];
  let list: { el: HTMLElement; tag: string } | null = null;
  let table: { body: HTMLElement; rows: number } | null = null;
  let statusSeen = false;
  let first = true;
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    if (line.trim() === '') { list = null; table = null; continue; }
    const isFirst = first;
    first = false;
    if (line.trimStart().startsWith('|')) {
      list = null;
      // Only the second row is the |---|---| separator; a later row of dashes is a body row.
      if (table?.rows === 1 && /^[\s|:-]+$/.test(line) && line.includes('-')) { table.rows++; continue; }
      if (table === null) {
        const el = make('table');
        const wrap = make('div', '', '', 'table-wrap');
        wrap.append(el);
        out.push(wrap);
        table = { body: el, rows: 0 };
      }
      const tr = make('tr');
      for (const c of cells(line)) tr.append(inline(c, make(table.rows === 0 ? 'th' : 'td')));
      table.body.append(tr);
      table.rows++;
      continue;
    }
    table = null;
    const item = /^\s*(?:([-*])|(\d+)\.) (.*)$/.exec(line);
    if (item !== null) {
      const tag = item[1] === undefined ? 'ol' : 'ul';
      if (list === null || list.tag !== tag) {
        list = { el: make(tag), tag };
        // A numbered list broken by a blank line or a sub-bullet goes on from its own number.
        if (tag === 'ol' && item[2] !== '1') list.el.setAttribute('start', item[2]);
        out.push(list.el);
      }
      list.el.append(inline(item[3], make('li')));
      continue;
    }
    list = null;
    const h = /^(#{1,3}) (.*)$/.exec(line);
    if (h !== null) {
      if (!(dropTitle && isFirst && h[1] === '#')) out.push(inline(h[2], make(`h${h[1].length + 1}`)));
    }
    // Only the first `Status:` line is the metadata; a later line that starts the same way is body text.
    else if (line.startsWith('Status:') && !statusSeen) statusSeen = true;
    else {
      const p = inline(line, pre(''));
      if (PLACEHOLDER.test(line.trim())) p.setAttribute('class', 'empty');
      out.push(p);
    }
  }
  return out;
};
// Cards of a feature show only what is not done yet; cto's `(files: …)` notes are noise here.
const taskText = (task: TaskView): string => task.text.replace(/\s*\([a-z]+:[^)]*\)/g, '');

// Sign-off paths on screen whose hash differs in a fresh read.
const changedSignoffs = (shown: DataGetOutput, fresh: DataGetOutput): string[] => {
  if ('error' in shown || 'error' in fresh) return [];
  const now = new Map((fresh.pending?.signoff ?? []).map((s) => [s.path, s.hash]));
  return (shown.pending?.signoff ?? []).filter((s) => now.has(s.path) && now.get(s.path) !== s.hash).map((s) => s.path);
};

export async function mountEditor(root: HTMLElement, frame: Frame): Promise<void> {
  // The one stylesheet of the frame, added at mount.
  const style = make('style');
  style.textContent = CSS;
  document.head.append(style);

  let wts: Worktree[] = [];
  let wtError: string | null = null; // the worktree list could not be read
  let id = '';
  let out: DataGetOutput | null = null; // null while loading
  let header = true;
  let tab: number | null = null; // null until the user picks one: Waiting on you when something waits, else Features
  let jumpTo: string | null = null; // the data-k of the section a count tile asked for, scrolled to after the next draw
  let notice = '';
  let signing: string | null = null; // path of the sign-off whose sign request is in flight
  const stale = new Set<string>(); // sign-off paths whose hash changed under an event reload; Approve waits for a re-read
  const expanded = new Set<string>(); // worktree id and sign-off path opened with Show all; kept across redraws
  // The open text box: a comment, a 不對… correction (`prefix` goes before the typed text) or a manual problem (`taskId`).
  let note: { key: string; draft: ItemDraft; prefix: string; taskId: string | null } | null = null;
  // Answers sent from this view, by worktree, file and line text, each with the line it was sent from, so the row shows what
  // went instead of its buttons; same-text lines are told apart by answeredLines.
  // shortcut: kept in memory only, so a refresh or a reopen shows the buttons again; read the inbox here if that confuses.
  const sent = new Map<string, { line: number | null; shown: string }[]>();
  // The lines of each row's same-text group in its file, as listed when the row was drawn.
  const peers = new WeakMap<ItemDraft, number[]>();
  let noteText = '';
  // The open box's input is rebuilt on every draw; focus is put back on the new one when the old one had it.
  let noteInput: HTMLInputElement | null = null;
  let noteFocused = false;
  let loadSeq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const shotCache = new Map<string, Promise<ShotReadOutput>>();

  const dash = (): Dashboard | null => (out !== null && !('error' in out) ? out : null);
  const lang = (): Lang => dash()?.lang ?? (frame.locale.startsWith('zh') ? 'zh-TW' : 'en');
  const t = () => TXT[lang()];

  // A manual load replaces what is shown and clears stale marks. An event reload (auto) does not swap a sign-off on
  // screen: when its hash changed, the old view stays and the doc is marked stale until the user re-reads it.
  const load = async (auto = false): Promise<void> => {
    const seq = ++loadSeq;
    if (!auto) { out = null; stale.clear(); sent.clear(); draw(); }
    let r: DataGetOutput;
    try {
      r = await frame.plugin.request<DataGetOutput>('data.get', { id, full: true });
    } catch (e) {
      r = { error: 'failed', detail: errText(e) };
    }
    if (seq !== loadSeq) return; // a newer worktree or reload won
    // A shown error has no sign-off to keep, so the stale marks go with it; else they would hold the error screen after a good read.
    if (auto && out !== null && !('error' in out)) {
      for (const p of changedSignoffs(out, r)) stale.add(p);
      if (stale.size > 0 && !('error' in r)) { draw(); return; }
    }
    stale.clear();
    out = r;
    draw();
  };

  const listWorktrees = async (): Promise<void> => {
    try {
      wts = (await frame.plugin.request<WorktreesOutput>('worktrees', {})).worktrees;
      wtError = null;
    } catch (e) {
      wtError = errText(e);
    }
  };

  // Refresh clears the notice, the screenshot cache (a failed read is tried again) and the worktree list (it may have failed before).
  const refresh = async (): Promise<void> => {
    notice = '';
    shotCache.clear();
    await listWorktrees();
    if (wtError !== null) { draw(); return; }
    if (!wts.some((w) => w.id === id)) id = wts[0]?.id ?? '';
    await load();
  };

  const approve = async (path: string, hash: string): Promise<void> => {
    if (signing !== null || stale.has(path)) return; // one sign at a time, and never with a stale hash
    signing = path;
    draw();
    let r: SignOutput;
    try {
      r = await frame.plugin.request<SignOutput>('sign', { id, path, hash });
    } catch (e) {
      r = { error: 'failed', detail: errText(e) };
    }
    signing = null;
    const L = t();
    notice = 'ok' in r ? L.signed
      : r.error === 'changed' ? L.changed
        : `${r.error === 'refused' ? L.refused : L.signFailed}: ${r.detail}`;
    await load();
  };

  // Sends the open comment; its draft is the one its 留言 button was pressed on.
  // File and quote, not the line, as the sidebar: lines move when the agent rewrites the ones above.
  const sentKey = (draft: ItemDraft) => `${id}|${draft.file ?? ''}|${draft.quote ?? ''}`;
  const rowKey = (draft: ItemDraft) => `${sentKey(draft)}|${draft.line ?? ''}`;
  // What was sent from this row, or undefined.
  const sentFrom = (draft: ItemDraft): string | undefined => {
    const marks = sent.get(sentKey(draft)) ?? [];
    if (marks.length === 0) return undefined;
    const lines = peers.get(draft) ?? [draft.line ?? 0];
    const a = answeredLines(lines, marks.map((m) => m.line)).get(lines.indexOf(draft.line ?? 0));
    return a === undefined ? undefined : marks[a].shown;
  };
  const markSent = (draft: ItemDraft, shown: string) => sent.set(sentKey(draft), [...(sent.get(sentKey(draft)) ?? []), { line: draft.line, shown }]);
  const busy = new Set<string>(); // rows whose one-click answer is in flight
  // One reply: `item.send`, or `manual` for a check (`taskId`). True when the worker took it; otherwise the notice says why.
  const deliver = async (draft: ItemDraft, text: string, taskId: string | null, ok = false): Promise<boolean> => {
    const L = t();
    let r: ItemSendOutput;
    try {
      r = taskId === null
        ? await frame.plugin.request<ItemSendOutput>('item.send', { id, item: { ...draft, text } })
        : await frame.plugin.request<ItemSendOutput>('manual', ok ? { id, taskId, ok: true } : { id, taskId, ok: false, text });
    } catch (e) {
      notice = `${L.noteFailed}: ${errText(e)}`;
      return false;
    }
    if ('error' in r) { notice = L.noteRefused; return false; }
    notice = r.sent ? L.noteSent : L.noteWaiting;
    return true;
  };
  // A one-click answer; the row then shows what was sent. A row already answered or still sending sends nothing.
  const answer = async (draft: ItemDraft, text: string, taskId: string | null = null, ok = false, shown = text): Promise<void> => {
    const k = rowKey(draft);
    if (busy.has(k) || sentFrom(draft) !== undefined) return;
    busy.add(k);
    try {
      if (await deliver(draft, text, taskId, ok)) markSent(draft, shown);
    } finally {
      busy.delete(k);
    }
    draw();
  };
  // The open box's text. A rejected request keeps the box and its text, so the user can send again.
  const sendNote = async (): Promise<void> => {
    if (note === null) return;
    const text = noteText.trim();
    if (text === '') { notice = t().noteRefused; draw(); return; }
    const { draft, prefix, taskId } = note;
    if (await deliver(draft, prefix + text, taskId)) {
      // A plain comment leaves the row's answer buttons; a correction or a problem is the row's answer.
      if (prefix !== '' || taskId !== null) markSent(draft, prefix + text);
      note = null;
      noteText = '';
    }
    draw();
  };

  // Storybook opens on the press itself: Orca refuses openExternal without a user gesture.
  const storyButton = (url: string): HTMLElement => {
    const b = make('button', t().storybook, 'storybook');
    b.addEventListener('click', () => {
      // shell is optional in the frame API: without it the button says so instead of throwing.
      if (frame.shell === undefined) { notice = t().noShell; draw(); return; }
      void frame.shell.openExternal(url);
    });
    return b;
  };

  // The 留言 button of one block, and its box when open. Each block passes the file and line it sits on.
  // The button is hidden until hover or focus within the block, but it stays in the DOM so Tab reaches it.
  const commentSlot = (draft: ItemDraft): HTMLElement =>
    noteSlot(t().comment, 'comment', `${draft.file ?? ''}:${draft.line ?? ''}`, draft, '', null, 'cmt');
  // A button that opens a text box under it: `prefix` goes before the typed text, `taskId` sends it as a manual problem.
  const noteSlot = (label: string, k: string, key: string, draft: ItemDraft, prefix: string, taskId: string | null, cls: string): HTMLElement => {
    const open = note?.key === key;
    const box = make('div', '', '', open ? `${cls} on` : cls);
    const b = make('button', label, k);
    b.addEventListener('click', () => {
      note = note?.key === key ? null : { key, draft, prefix, taskId };
      noteText = '';
      draw();
    });
    box.append(b);
    if (open) {
      const input = make('input', '', 'note-text') as HTMLInputElement;
      input.value = noteText;
      input.addEventListener('input', () => { noteText = input.value; });
      input.addEventListener('focus', () => { noteFocused = true; });
      input.addEventListener('blur', () => { noteFocused = false; });
      noteInput = input;
      const send = make('button', t().send, 'note-send');
      send.addEventListener('click', () => { void sendNote(); });
      box.append(input, send);
    }
    return box;
  };

  // One block of content: its heading (if any), its 留言 button, and its body.
  const block = (heading: string | null, draft: ItemDraft, body: HTMLElement[]): HTMLElement => {
    const sec = make('div', '', '', 'sec');
    const head = make('div', '', '', 'sec-head');
    if (heading !== null) head.append(make('h4', heading));
    head.append(make('span', '', '', 'grow'), commentSlot(draft));
    sec.append(head, ...body);
    return sec;
  };

  const shotSlot = (path: string): HTMLElement => {
    const slot = make('div');
    const key = `${id}:${path}`;
    let p = shotCache.get(key);
    if (p === undefined) {
      p = frame.plugin.request<ShotReadOutput>('shot.read', { id, path }).catch(() => ({ error: 'refused', path }) as ShotReadOutput);
      shotCache.set(key, p);
    }
    void p.then((r) => {
      if ('dataUrl' in r) {
        const img = make('img') as HTMLImageElement;
        img.src = r.dataUrl;
        img.alt = path;
        img.setAttribute('style', 'max-width:100%;height:auto');
        slot.append(img);
      } else {
        slot.textContent = r.error === 'too_large' ? t().shotTooLarge(r.path) : t().shotFailed(r.path);
      }
    });
    return slot;
  };

  const docBody = (doc: Doc | null | undefined): HTMLElement => {
    if (!doc) return make('div', t().missingDoc, '', 'notice');
    const box = make('div', '', '', 'panel');
    for (const s of doc.sections) {
      box.append(block(s.heading, { kind: 'comment', file: doc.path, line: s.line, quote: s.quote, text: '' }, markdown(s.text)));
    }
    return box;
  };

  const taskRow = (task: TaskView): HTMLElement => {
    const row = make('div', '', '', 'task');
    row.append(make('span', task.id, '', 'task-id'), make('span', taskText(task), '', 'task-text'));
    return row;
  };

  // A feature card: name, status, progress, purpose; its CONCEPT blocks; and, while active, its open tasks.
  const featureCard = (f: FeatureView): HTMLElement => {
    const L = t();
    const done = f.tasks.filter((x) => x.done).length;
    const total = f.tasks.length;
    const card = make('section', '', '', 'card');
    const head = make('div', '', '', 'card-head');
    const bar = make('span', '', '', 'prog');
    const fill = make('span');
    fill.setAttribute('style', `width:${total === 0 ? 0 : Math.round((done / total) * 100)}%`);
    bar.append(fill);
    head.append(make('b', f.slug), make('span', L.status[f.status], '', 'chip'), bar, make('span', `${done}/${total}`, 'progress', 'muted'));
    card.append(head, make('p', f.purpose));
    // The CONCEPT sections sit in a disclosure, open only for an active feature, so a done feature stays one card high.
    const more = document.createElement('details');
    if (f.status === 'active') more.open = true;
    more.append(make('summary', L.concept, '', 'muted'));
    if ((f.concept?.sections ?? []).length > 0) card.append(more);
    for (const s of f.concept?.sections ?? []) {
      more.append(block(s.heading, { kind: 'comment', file: f.concept?.path ?? null, line: s.line, quote: s.quote, text: '' }, markdown(s.text)));
    }
    if (f.status === 'active') card.append(...f.tasks.filter((x) => !x.done).slice(0, 8).map(taskRow));
    return card;
  };

  const tabBody = (d: Dashboard, cur: number): HTMLElement[] => {
    const L = t();
    switch (cur) {
      case 0:
        return waitingBody(d);
      case 1:
        return (d.features ?? []).map(featureCard);
      case 2:
        return (d.pages ?? []).map((p) => block(null,
          { kind: 'comment', file: d.docs?.ux?.path ?? null, line: p.line, quote: p.text, text: '' },
          [make('div', `${p.id} ${p.text} — ${p.features.join(', ')}`)]));
      case 3:
        return (d.components ?? []).map((c) => {
          const body = [
            make('div', c.path, '', 'muted'),
            make('div', `${L.usedBy}: ${c.usedBy.join(', ')}`), make('div', `${L.plannedBy}: ${c.plannedBy.join(', ')}`),
          ];
          if (c.story !== null) body.push(storyButton(c.story));
          // `shots` names screenshot folders (`<task>-<round>`); their PNGs are listed under `screenshots`.
          const paths = c.shots.flatMap((name) => (d.screenshots ?? []).filter((s) => s.name === name)
            .flatMap((s) => s.urls.flatMap((u) => u.files.map((f) => f.path))));
          if (paths.length > 0) body.push(make('h4', L.shots));
          for (const path of paths) body.push(shotSlot(path));
          return block(c.name, { kind: 'comment', file: d.docs?.design?.path ?? null, line: c.line, quote: c.quote, text: '' }, body);
        });
      case 4:
        return [docBody(d.docs?.product)];
      case 5:
        return [docBody(d.docs?.architecture)];
      default:
        return (d.screenshots ?? []).map((s) => {
          const box = make('section', '', '', 'card');
          box.append(make('h3', `${s.name} · ${s.task}`));
          for (const u of s.urls) for (const f of u.files) box.append(shotSlot(f.path));
          return box;
        });
    }
  };

  const button = (label: string, k: string, onClick: () => void, cls = ''): HTMLElement => {
    const b = make('button', label, k, cls);
    b.addEventListener('click', onClick);
    return b;
  };
  const draftOf = (kind: 'assumed' | 'leftForUser', f: Found, found: Found[]): ItemDraft => {
    const draft: ItemDraft = { kind, file: f.file, line: f.line, quote: f.text, text: '' };
    peers.set(draft, found.filter((g) => g.file === f.file && g.text === f.text).map((g) => g.line));
    return draft;
  };
  // A row's answer buttons, or what was already sent from it.
  const answerRow = (draft: ItemDraft, buttons: HTMLElement[]): HTMLElement => {
    const row = make('div', '', '', 'act');
    const done = sentFrom(draft);
    if (done === undefined) row.append(...buttons);
    else row.append(make('span', `${t().sent}${done}`, 'sent', 'muted'));
    return row;
  };
  // One answerable block; `item` marks it for the count of rows.
  const item = (heading: string | null, draft: ItemDraft, body: HTMLElement[]): HTMLElement => {
    const b = block(heading, draft, body);
    b.setAttribute('data-k', 'item');
    return b;
  };
  const section = (k: string, title: string): HTMLElement => {
    const sec = make('section', '', k, 'pending');
    sec.append(make('h2', title));
    return sec;
  };

  // Manual checks: what to look at and where, with Confirm and Problem as in the sidebar.
  const manualSection = (d: Dashboard): HTMLElement | null => {
    const checks = d.pending?.manual ?? [];
    if (checks.length === 0) return null;
    const L = t();
    const sec = section('manual', L.tiles[1]);
    for (const m of checks) {
      const draft: ItemDraft = { kind: 'manual', file: m.file, line: m.line, quote: m.task, text: '' };
      sec.append(item(m.id, draft, [
        make('div', m.where === null ? m.what : `${m.what} · ${m.where}`),
        answerRow(draft, [
          button(L.confirm, 'confirm', () => { void answer(draft, '', m.id, true, L.confirm); }, 'primary'),
          noteSlot(L.problem, 'problem', `${rowKey(draft)}|problem`, draft, '', m.id, 'act'),
        ]),
      ]));
    }
    return sec;
  };

  // Assumed lines, grouped by file; each answers Correct or Wrong…, and a file answers All correct at once.
  const assumedSection = (d: Dashboard): HTMLElement | null => {
    const found = d.pending?.assumed ?? [];
    if (found.length === 0) return null;
    const L = t();
    const R = REPLIES[lang()];
    const sec = section('assumed', L.tiles[2]);
    for (const file of [...new Set(found.map((f) => f.file))]) {
      const rows = found.filter((f) => f.file === file).map((f) => ({ f, draft: draftOf('assumed', f, found) }));
      const open = rows.filter((r) => sentFrom(r.draft) === undefined);
      const head = make('div', '', '', 'group-head');
      head.append(make('span', file, '', 'muted'), make('span', '', '', 'grow'));
      if (open.length > 0) {
        head.append(button(L.allCorrect, 'all-correct', () => {
          void (async () => {
            for (const r of open) await answer(r.draft, R.correct);
          })();
        }));
      }
      sec.append(head);
      for (const { f, draft } of rows) {
        sec.append(item(null, draft, [
          make('div', `:${f.line}`, '', 'muted'),
          pre(f.text.replace(/^\s*(?:[-*]\s+)?(?:Assumed:\s*)?/, '')),
          answerRow(draft, [
            button(L.correct, 'correct', () => { void answer(draft, R.correct); }, 'primary'),
            noteSlot(L.wrong, 'wrong', `${rowKey(draft)}|wrong`, draft, R.wrong, null, 'act'),
          ]),
        ]));
      }
    }
    return sec;
  };

  // Left-for-the-user items of the last review: Fix it, Leave it, or a comment (the block's own 留言).
  const decideSection = (d: Dashboard): HTMLElement | null => {
    const found = d.pending?.leftForUser ?? [];
    if (found.length === 0) return null;
    const L = t();
    const R = REPLIES[lang()];
    const sec = section('decide', L.tiles[3]);
    for (const f of found) {
      const draft = draftOf('leftForUser', f, found);
      sec.append(item(null, draft, [
        make('div', `${f.file}:${f.line}`, '', 'muted'),
        pre(f.text),
        answerRow(draft, [
          button(L.fix, 'fix', () => { void answer(draft, R.fix); }),
          button(L.leave, 'leave', () => { void answer(draft, R.leave); }),
        ]),
      ]));
    }
    return sec;
  };

  // The Waiting on you tab; `anchors` keeps each section for the count tiles to scroll to.
  const anchors = new Map<string, HTMLElement>();
  const waitingBody = (d: Dashboard): HTMLElement[] => {
    anchors.clear();
    const parts: [string, HTMLElement | null][] = [
      ['pending', pendingSection(d)], ['manual', manualSection(d)], ['assumed', assumedSection(d)], ['decide', decideSection(d)],
    ];
    const shown: HTMLElement[] = [];
    for (const [k, el] of parts) {
      if (el === null) continue;
      anchors.set(k, el);
      shown.push(el);
    }
    return shown.length > 0 ? shown : [make('div', t().nothing, 'nothing', 'notice')];
  };

  // What a sign-off card shows before the full text: the changes since the last sign-off, then the Assumed lines.
  const summaryBox = (sum: SignoffSummary): HTMLElement => {
    const L = t();
    const box = make('div', '', 'summary', 'summary');
    if (!sum.previous) box.append(make('b', L.noPrevious), ...sum.headings.map((h) => make('div', h)));
    else if (sum.changes.length === 0) box.append(make('b', L.same));
    else {
      box.append(make('b', L.since));
      for (const c of sum.changes) {
        box.append(make('div', `${L.change[c.change]} ${c.heading}`, '', 'change'),
          ...c.added.map((l) => make('div', `+ ${l}`, '', 'line added')), ...c.removed.map((l) => make('div', `− ${l}`, '', 'line removed')));
      }
    }
    const assumed = sum.assumed.map((l) => l.trim().replace(/^-\s+/, '').replace(/^Assumed:\s*/, ''));
    box.append(make('b', assumed.length ? L.assumedCount(assumed.length) : L.noAssumed), ...assumed.map((l) => make('div', l, '', 'line')));
    return box;
  };

  // The sign-off cards: each draft's summary, its full text behind Show all, and its Approve in the foot. Absent when nothing waits for sign-off.
  const pendingSection = (d: Dashboard): HTMLElement | null => {
    const drafts = d.pending?.signoff ?? [];
    if (drafts.length === 0) return null;
    const L = t();
    const sec = make('section', '', 'pending', 'pending');
    sec.append(make('h2', L.pending));
    for (const s of drafts) {
      const card = make('div', '', '', 'sign');
      const head = make('div', '', '', 'sign-head');
      head.append(make('b', `${s.name} · ${s.status}`), make('span', s.path, '', 'muted'));
      const ek = `${id}|${s.path}`;
      const doc = make('div', '', '', expanded.has(ek) ? 'doc' : 'doc folded');
      doc.append(...markdown(s.text, true));
      const more = make('button', expanded.has(ek) ? L.collapse : L.showAll, 'expand', 'expand');
      more.addEventListener('click', () => {
        if (!expanded.delete(ek)) expanded.add(ek);
        draw();
      });
      const foot = make('div', '', '', 'sign-foot');
      const btn = make('button', L.approve, 'approve', 'primary') as HTMLButtonElement;
      btn.disabled = signing === s.path || stale.has(s.path);
      btn.addEventListener('click', () => { void approve(s.path, s.hash); });
      foot.append(make('span', L.signNote, '', 'muted'), make('span', '', '', 'grow'));
      if (stale.has(s.path)) {
        const reread = make('button', L.refresh, 'reread');
        reread.addEventListener('click', () => { void refresh(); });
        foot.append(make('div', L.changed, 'stale', 'error'), reread);
      }
      foot.append(btn);
      card.append(head, ...(s.summary ? [summaryBox(s.summary)] : []), more, doc, foot);
      sec.append(card);
    }
    return sec;
  };

  const content = (): HTMLElement[] => {
    const L = t();
    // The header is checked first: a file that is not cto's INDEX gets only this message.
    if (!header) return [make('div', L.notCto, 'error')];
    if (wtError !== null) return [make('div', `${L.worktreesFailed}: ${wtError}`, 'error')];
    if (out === null) return [make('div', L.loading)];
    if ('error' in out) {
      const msg = out.error === 'cto_not_found' ? L.notFound
        : out.error === 'too_large' ? `${L.tooLarge}: ${out.detail}`
          : `${L.failed}: ${out.detail}`;
      const retry = make('button', L.retry, 'retry');
      retry.addEventListener('click', () => { void load(); });
      return [make('div', msg, 'error'), retry];
    }
    const d = out;
    if (d.schema !== 1) return [make('div', L.version, 'error')];
    if (!d.flow) return [make('div', L.noDocs, 'notice')];
    const pend = d.pending ?? { signoff: [], assumed: [], leftForUser: [], manual: [] };
    const counts = [pend.signoff.length, pend.manual.length, pend.assumed.length, pend.leftForUser.length];
    const cur = tab ?? (counts.some((n) => n > 0) ? 0 : 1);
    // Each count tile opens Waiting on you at its section; the section is scrolled to after the draw.
    const SECTIONS = ['pending', 'manual', 'assumed', 'decide'];
    const tiles = make('div', '', 'todo', 'todo');
    L.tiles.forEach((label, i) => {
      const tile = make('button', '', 'tile', 'tile') as HTMLButtonElement;
      tile.append(make('b', String(counts[i])), make('span', label));
      tile.disabled = counts[i] === 0;
      tile.addEventListener('click', () => { tab = 0; jumpTo = SECTIONS[i]; draw(); });
      tiles.append(tile);
    });
    const bar = make('div', '', '', 'tabs');
    L.tabs.forEach((label, i) => {
      const b = make('button', label, 'tab', i === cur ? 'on' : '');
      b.addEventListener('click', () => { tab = i; draw(); });
      bar.append(b);
    });
    const panel = make('div', '', 'panel', 'panel');
    panel.append(...tabBody(d, cur));
    return [tiles, bar, panel];
  };

  const draw = (): void => {
    // Read before the swap: removing the old input may fire its blur, which must not cancel the restore.
    const keepFocus = noteFocused;
    const bar = make('div', '', '', 'bar');
    const sel = make('select', '', 'wt') as HTMLSelectElement;
    for (const w of wts) {
      const o = make('option', `${w.name} (${w.branch ?? ''})`) as HTMLOptionElement;
      o.value = w.id;
      sel.append(o);
    }
    sel.value = id;
    sel.addEventListener('change', () => { id = sel.value; notice = ''; void load(); });
    const refreshBtn = make('button', t().refresh, 'refresh');
    refreshBtn.addEventListener('click', () => { void refresh(); });
    bar.append(sel);
    const stage = dash()?.stage;
    if (stage !== undefined) bar.append(make('span', stage, 'stage', 'chip'));
    bar.append(make('span', '', '', 'grow'), refreshBtn);
    const body = make('div', '', '', 'cto');
    body.append(bar);
    if (notice !== '') body.append(make('div', notice, 'notice'));
    body.append(...content());
    root.replaceChildren(body);
    // The old input is gone, so the flag says no until the new one takes focus (its focus listener sets it again).
    noteFocused = false;
    if (keepFocus && noteInput !== null) noteInput.focus();
    if (jumpTo !== null) {
      const target = anchors.get(jumpTo);
      jumpTo = null;
      target?.scrollIntoView({ block: 'start' });
    }
  };

  // A reload is one trailing 2 s after the last event for the worktree on screen.
  const reloadSoon = (wsId: string | undefined): void => {
    if (wsId !== id) return;
    clearTimeout(timer);
    timer = setTimeout(() => { void load(true); }, 2000);
  };
  frame.on('agent.status.changed', (e) => reloadSoon(e.workspaceListId));
  frame.on('workspace.changed', (e) => reloadSoon(e.context?.workspaceId));
  // The dropdown follows created and removed worktrees. The doc on screen is kept (no auto swap) unless its worktree is gone.
  const worktreesChanged = async (): Promise<void> => {
    const before = id;
    await listWorktrees();
    if (wtError !== null) { draw(); return; }
    if (!wts.some((w) => w.id === id)) id = wts[0]?.id ?? '';
    if (id !== before) { await load(); return; }
    draw();
  };
  frame.on('workspace.created', () => { void worktreesChanged(); });
  frame.on('workspace.removed', () => { void worktreesChanged(); });

  const [session, ctx] = await Promise.all([
    frame.document.session<string>({
      decode: (c) => (c.kind === 'text' ? c.text ?? '' : ''),
      encode: (v) => ({ kind: 'text', text: v }),
    }),
    frame.host.call('workspace.readContext', {}).catch(() => null) as Promise<{ workspaceId?: string } | null>,
  ]);
  header = isCtoIndex(session.value);
  session.onReplace((v) => { header = isCtoIndex(v); draw(); });
  await listWorktrees();
  id = wts.find((w) => w.id === ctx?.workspaceId)?.id ?? wts[0]?.id ?? '';
  if (wtError !== null) { draw(); return; }
  await load();
}

// Orca loads this module in the editor frame. Under Node (the tests) there is no document, so nothing runs.
if (typeof document !== 'undefined' && (globalThis as { orca?: Frame }).orca !== undefined) {
  document.body.style.cssText = 'margin:0;padding:12px;overflow-x:hidden;font:12px ui-sans-serif,system-ui,sans-serif;color:var(--orca-foreground);background:var(--orca-background)';
  // A failed start would leave a blank frame; show the error instead.
  mountEditor(document.body, (globalThis as { orca: Frame }).orca).catch((e: unknown) => {
    const err = document.createElement('pre');
    err.textContent = `cto: ${e instanceof Error ? e.stack ?? e.message : String(e)}`;
    document.body.replaceChildren(err);
  });
} else if (typeof document !== 'undefined') {
  document.body.textContent = 'cto: window.orca is missing at load';
}
