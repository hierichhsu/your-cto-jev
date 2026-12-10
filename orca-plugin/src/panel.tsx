// The sidebar panel: what needs the user across worktrees, and the comments and confirmations that go back to the agent.
import {
  atom, env, on, plugin, read, set, storage, update,
  Button, Callout, Card, EmptyState, Heading, IconButton, Input, List, ListItem, Row, Spinner, Stack, Text,
} from 'orca';
import type { OrcaNode, PanelContext } from 'orca';
import type {
  Dashboard, DataGetOutput, DashboardPending, Found, InboxItem, ItemDraft, Lang, Worktree, WorktreeState,
} from './protocol';

const INDEX = 'docs/cto_jev/INDEX.md';
const INBOX = 'inbox';
const DEBOUNCE_MS = 2000;
const EMPTY: DashboardPending = { signoff: [], assumed: [], leftForUser: [], manual: [] };
const STATE_LABEL: Record<WorktreeState, [string, string]> = {
  working: ['工作中', 'Working'],
  permission: ['等你回應', 'Needs your reply'],
  done: ['做完了', 'Done'],
  active: ['閒置', 'Idle'],
  inactive: ['閒置', 'Idle'],
};

type Note = { id: string; key: string; mode: 'comment' | 'problem'; taskId: string | null; draft: ItemDraft };
type Tr = (zh: string, en: string) => string;

const worktrees = atom<Worktree[] | null>(null);
const dashes = atom<Record<string, DataGetOutput>>({});
const inbox = atom<InboxItem[]>([]);
const selected = atom<string | null>(null);
const note = atom<Note | null>(null);
const noteText = atom('');
const hint = atom<string | null>(null);
// Each debounce timer belongs to one worktree; setup clears them when the panel closes.
const timers = new Map<string, ReturnType<typeof setTimeout>>();

const langNow = (): Lang => {
  for (const d of Object.values(read(dashes))) if (!('error' in d) && d.lang) return d.lang;
  return env.locale.toLowerCase().startsWith('zh') ? 'zh-TW' : 'en';
};
const tr: Tr = (zh, en) => (langNow() === 'zh-TW' ? zh : en);
const guard = (fn: () => unknown) => () => {
  void (async () => {
    try { await fn(); } catch (e) { set(hint, (e as Error).message); }
  })();
};

const refreshWorktrees = async (): Promise<Worktree[]> => {
  const { worktrees: list } = await plugin.request('worktrees', {});
  set(worktrees, list);
  return list;
};
const reloadInbox = async () => set(inbox, ((await storage.get(INBOX)) ?? []) as InboxItem[]);
const loadDash = async (id: string) => {
  const out = await plugin.request('data.get', { id, full: false })
    .catch((e: Error): DataGetOutput => ({ error: 'failed', detail: e.message }));
  update(dashes, (d) => ({ ...d, [id]: out }));
};
const reloadAll = async () => {
  const list = await refreshWorktrees();
  await Promise.all([reloadInbox(), ...list.map((w) => loadDash(w.id))]);
};

// The panel's only host calls besides storage are plugin requests; each one that the worker refuses shows a hint.
const refusedHint = (t: Tr) => set(hint, t('沒有送出：worktree 不存在，或內容是空的', 'Not sent: unknown worktree, or the text is empty'));
const openFile = async (id: string, file: string, t: Tr) => {
  const r = await plugin.request('open', { id, file });
  set(hint, 'error' in r ? t('Orca 打不開這個檔案', 'Orca could not open this file') : null);
};
// A missing INDEX.md is the usual failure (no feature yet), so the message says how to create it.
const openSignoff = async (id: string, t: Tr) => {
  const r = await plugin.request('open', { id, file: INDEX });
  set(hint, 'error' in r
    ? t('先在這個 worktree 跑 `cto brief` 產生 INDEX.md', 'Run `cto brief` in this worktree to create INDEX.md')
    : t('切到 cto 檢視', 'Switch to the cto view'));
};

const sendNote = async (n: Note, t: Tr) => {
  const text = read(noteText).trim();
  if (!text) return refusedHint(t);
  const r = n.mode === 'problem' && n.taskId !== null
    ? await plugin.request('manual', { id: n.id, taskId: n.taskId, ok: false, text })
    : await plugin.request('item.send', { id: n.id, item: { ...n.draft, text } });
  if ('error' in r) return refusedHint(t);
  set(note, null);
  set(noteText, '');
  set(hint, null);
  await reloadInbox();
};
const confirmManual = async (id: string, taskId: string, t: Tr) => {
  const r = await plugin.request('manual', { id, taskId, ok: true });
  if ('error' in r) return refusedHint(t);
  set(hint, null);
  await reloadInbox();
};
const openNote = (n: Note) => {
  set(note, n);
  set(noteText, '');
};

const keyOf = (id: string, d: ItemDraft, taskId: string | null) => [id, d.kind, d.file ?? '', d.line ?? '', taskId ?? ''].join('|');
// A pending line that the inbox already holds (same file and quoted line) is not waiting any more: its status shows in the replies list.
const sentAlready = (box: InboxItem[], id: string, file: string, text: string) =>
  box.some((i) => i.workspace === id && i.file === file && i.quote === text);
// Only an unhandled confirm disables Confirm; a problem report never counts as a confirm.
const confirmPending = (box: InboxItem[], id: string, taskId: string) =>
  box.some((i) => i.workspace === id && i.kind === 'manual' && i.handled === null
    && (i.text === `${taskId} manual 已確認` || i.text === `${taskId} manual confirmed`));

export function setup(ctx: PanelContext) {
  const schedule = (id: string) => {
    if (!read(worktrees)?.some((w) => w.id === id)) return;
    clearTimeout(timers.get(id));
    // Trailing: the read happens 2 s after the last event, so the agent's final write is always seen.
    timers.set(id, setTimeout(() => {
      timers.delete(id);
      void loadDash(id);
    }, DEBOUNCE_MS));
  };
  ctx.subscriptions.push(on('agent.status.changed', (e) => {
    if (!e.workspaceListId) return;
    void refreshWorktrees();
    schedule(e.workspaceListId);
  }));
  ctx.subscriptions.push(on('workspace.changed', (e) => {
    const id = e.context?.workspaceId;
    if (!id) return;
    void refreshWorktrees();
    schedule(id);
  }));
  ctx.subscriptions.push(storage.onDidChange((c) => {
    if (c.key === INBOX) void reloadInbox();
  }));
  void reloadAll().catch((e: Error) => set(hint, e.message));
  return () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  };
}

function commentRow(w: Worktree, kind: 'assumed' | 'leftForUser', f: Found, t: Tr): OrcaNode {
  const draft: ItemDraft = { kind, file: f.file, line: f.line, quote: f.text, text: '' };
  const n: Note = { id: w.id, key: keyOf(w.id, draft, null), mode: 'comment', taskId: null, draft };
  return (
    <Stack gap="xs">
      <Text>{f.text}</Text>
      <Row gap="sm" align="center">
        <Text muted>{`${f.file}:${f.line}`}</Text>
        <Button variant="ghost" size="sm" onPress={guard(() => openNote(n))}>{t('留言', 'Comment')}</Button>
      </Row>
      {read(note)?.key === n.key ? noteBox(n, t) : null}
    </Stack>
  );
}

function manualRow(w: Worktree, m: { id: string; what: string; where: string | null; file: string; line: number }, done: boolean, t: Tr): OrcaNode {
  // The task line's text is what the worker finds again when the line has moved; `what` is the manual item's text.
  const draft: ItemDraft = { kind: 'manual', file: m.file, line: m.line, quote: m.what, text: '' };
  const comment: Note = { id: w.id, key: keyOf(w.id, draft, m.id), mode: 'comment', taskId: null, draft };
  const problem: Note = { ...comment, key: `${comment.key}|problem`, mode: 'problem', taskId: m.id };
  const open = read(note)?.key;
  return (
    <Stack gap="xs">
      <Text>{m.what}</Text>
      {m.where ? <Text muted>{m.where}</Text> : null}
      <Row gap="sm" align="center">
        <Button size="sm" disabled={done} onPress={guard(() => confirmManual(w.id, m.id, t))}>{t('確認', 'Confirm')}</Button>
        <Button size="sm" variant="outline" onPress={guard(() => openNote(problem))}>{t('有問題', 'Problem')}</Button>
        <Button size="sm" variant="ghost" onPress={guard(() => openNote(comment))}>{t('留言', 'Comment')}</Button>
      </Row>
      {done ? <Text muted>{t('已確認，等 agent 做完這一輪', 'Confirmed; waiting for the agent to finish its turn')}</Text> : null}
      {open === comment.key || open === problem.key ? noteBox(read(note) as Note, t) : null}
    </Stack>
  );
}

function noteBox(n: Note, t: Tr): OrcaNode {
  return (
    <Row gap="sm" align="end">
      <Input
        label={n.mode === 'problem' ? t('問題內容', 'Problem') : t('留言內容', 'Message')}
        value={read(noteText)}
        onChange={(v: string) => set(noteText, v)}
      />
      <Button onPress={guard(() => sendNote(n, t))}>{t('送出', 'Send')}</Button>
    </Row>
  );
}

function waitingCard(w: Worktree, d: Dashboard, box: InboxItem[], t: Tr): OrcaNode | null {
  const p = d.pending ?? EMPTY;
  const rows: OrcaNode[] = [];
  for (const s of p.signoff) {
    rows.push(
      <Row justify="between" align="center">
        <Text>{s.name}</Text>
        <Button variant="outline" size="sm" onPress={guard(() => openSignoff(w.id, t))}>{t('打開簽核', 'Open sign-off')}</Button>
      </Row>,
    );
  }
  for (const f of p.assumed) if (!sentAlready(box, w.id, f.file, f.text)) rows.push(commentRow(w, 'assumed', f, t));
  for (const f of p.leftForUser) if (!sentAlready(box, w.id, f.file, f.text)) rows.push(commentRow(w, 'leftForUser', f, t));
  for (const m of p.manual) rows.push(manualRow(w, m, confirmPending(box, w.id, m.id), t));
  return rows.length === 0 ? null : <Card title={w.name}>{rows}</Card>;
}

export default function Panel(): OrcaNode {
  const t: Tr = tr;
  const dash = read(dashes);
  const list = read(worktrees) ?? [];
  const box = read(inbox);
  const sel = read(selected);
  const all = Object.values(dash);
  const nameOf = (id: string) => list.find((w) => w.id === id)?.name ?? id;
  // Loading until every worktree has an answer from data.get, so an empty list is not shown before the first answer.
  const loading = read(worktrees) === null || list.some((w) => dash[w.id] === undefined);

  // Setup problems replace the whole panel: the person can only retry or update.
  if (all.some((d) => 'error' in d && d.error === 'cto_not_found')) {
    return (
      <Stack gap="md">
        <Callout tone="warning">{t('Orca 找不到 cto，請確認 cto 在 PATH 上', 'Orca cannot find cto. Check that cto is on PATH.')}</Callout>
        <Button onPress={guard(reloadAll)}>{t('重試', 'Retry')}</Button>
      </Stack>
    );
  }
  if (all.some((d) => !('error' in d) && d.schema !== 1)) {
    return <Callout tone="warning">{t('cto 和 plugin 版本不符，請更新', 'cto and the plugin versions differ; update both')}</Callout>;
  }

  const cards: OrcaNode[] = [];
  for (const w of list) {
    const d = dash[w.id];
    if (!d) continue;
    if ('error' in d) {
      if (d.error === 'too_large') cards.push(<Callout tone="warning">{`${t('資料太大：', 'Data too large: ')}${w.name}`}</Callout>);
      if (d.error === 'failed') cards.push(<Callout tone="warning">{`${t('讀取失敗：', 'Could not read: ')}${w.name}${t('：', ': ')}${d.detail}`}</Callout>);
      continue;
    }
    if (!d.flow) continue;
    const card = waitingCard(w, d, box, t);
    if (card) cards.push(card);
  }

  const selDash = sel ? dash[sel] : undefined;

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>{t('待你處理', 'Waiting on you')}</Heading>
        <IconButton icon="refresh" label={t('重新整理', 'Refresh')} onPress={guard(reloadAll)} />
      </Row>
      {read(hint) ? <Text muted>{read(hint)}</Text> : null}
      {cards.length > 0 ? cards
        : loading ? <Spinner label={t('讀取中', 'Loading')} />
        : <EmptyState title={t('沒有待你處理的事', 'Nothing waiting on you')} />}

      <List label={t('Worktree', 'Worktrees')}>
        {list.map((w) => (
          <ListItem
            title={w.name}
            description={`${w.branch ?? ''} · ${tr2(w.state, t)}`}
            current={sel === w.id}
            onPress={() => set(selected, w.id)}
          />
        ))}
      </List>
      {sel && selDash && !('error' in selDash) && !selDash.flow
        ? <Callout>{t('這個 worktree 沒有 docs/cto_jev/', 'This worktree has no docs/cto_jev/')}</Callout>
        : null}

      <Heading level={3}>{t('留言紀錄', 'Replies')}</Heading>
      {box.map((i) => (
        <Stack gap="xs">
          <Text muted>{`${nameOf(i.workspace)} · ${i.file ?? ''}${i.line ? `:${i.line}` : ''}`}</Text>
          <Text>{i.text}</Text>
          {i.handled
            ? <Button variant="ghost" size="sm" onPress={guard(() => openFile(i.workspace, i.handled!.where.replace(/:\d+$/, ''), t))}>
                {`${t('已寫到 ', 'Written to ')}${i.handled.where}`}
              </Button>
            : i.sentAt !== null
              ? <Row gap="sm" align="center">
                  <Text muted>{`${t('已送到 ', 'Sent to ')}${i.terminalTitle ?? ''}`}</Text>
                  {i.terminalId ? <Button variant="ghost" size="sm" onPress={guard(() => plugin.request('focus', { terminalId: i.terminalId! }))}>{t('前往', 'Go')}</Button> : null}
                </Row>
              : <Text muted>{t('等 agent 做完這一輪', 'Waiting for the agent to finish its turn')}</Text>}
        </Stack>
      ))}
    </Stack>
  );
}

// The state label for a worktree row, in the panel's language.
function tr2(s: WorktreeState, t: Tr): string {
  const [zh, en] = STATE_LABEL[s];
  return t(zh, en);
}
