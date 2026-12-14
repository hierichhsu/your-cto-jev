// The sidebar panel: what needs the user across worktrees, and the comments and confirmations that go back to the agent.
import {
  atom, env, on, plugin, read, set, storage, update,
  Badge, Button, Callout, Card, Collapsible, EmptyState, Heading, IconButton, Input, List, ListItem, Row, Spinner, Stack, Text,
} from 'orca';
import type { OrcaNode, PanelContext } from 'orca';
import type {
  Dashboard, DataGetOutput, DashboardPending, Found, InboxItem, ItemDraft, Lang, ManualItem, Worktree, WorktreeState,
} from './protocol';
import { REPLIES, answeredLines } from './protocol';

const INDEX = 'docs/cto_jev/INDEX.md';
const INBOX = 'inbox';
const DEBOUNCE_MS = 2000;
// The side group (Assumed and Decide) lists this many rows; the rest go to the full view.
const SIDE_LIMIT = 4;
const EMPTY: DashboardPending = { signoff: [], assumed: [], leftForUser: [], manual: [] };
const STATE_LABEL: Record<WorktreeState, [string, string]> = {
  working: ['工作中', 'Working'],
  permission: ['等你回應', 'Needs your reply'],
  done: ['做完了', 'Done'],
  active: ['閒置', 'Idle'],
  inactive: ['閒置', 'Idle'],
};

// `prefix` goes before the typed text: a 不對… correction sends the fixed reply's start plus what the user wrote.
type Note = { id: string; key: string; mode: 'comment' | 'problem'; taskId: string | null; draft: ItemDraft; prefix?: string };
type Tr = (zh: string, en: string) => string;
type Tone = 'neutral' | 'accent' | 'warning';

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
    : t('已打開整頁檢視', 'Opened the full view'));
};

const sendNote = async (n: Note, t: Tr) => {
  const text = read(noteText).trim();
  if (!text) return refusedHint(t);
  const r = n.mode === 'problem' && n.taskId !== null
    ? await plugin.request('manual', { id: n.id, taskId: n.taskId, ok: false, text })
    : await plugin.request('item.send', { id: n.id, item: { ...n.draft, text: (n.prefix ?? '') + text } });
  if ('error' in r) return refusedHint(t);
  set(note, null);
  set(noteText, '');
  set(hint, null);
  await reloadInbox();
};
// A one-click answer; once the inbox holds it, the row leaves the waiting list.
const sendReply = async (id: string, draft: ItemDraft, text: string, t: Tr) => {
  const r = await plugin.request('item.send', { id, item: { ...draft, text } });
  if ('error' in r) return refusedHint(t);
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
// Same-text lines of a file each need their own answer, matched by line (answeredLines).
const waiting = (box: InboxItem[], id: string, found: Found[]): Found[] => found.filter((f) => {
  const same = found.filter((g) => g.file === f.file && g.text === f.text);
  const from = box.filter((i) => i.workspace === id && i.file === f.file && i.quote === f.text).map((i) => i.line);
  return !answeredLines(same.map((g) => g.line), from).has(same.indexOf(f));
});
// Only an unhandled confirm disables Confirm; a problem report never counts as a confirm.
const confirmPending = (box: InboxItem[], id: string, taskId: string) =>
  box.some((i) => i.workspace === id && i.kind === 'manual' && i.handled === null
    && (i.text === `${taskId} manual 已確認` || i.text === `${taskId} manual confirmed`));

export function setup(ctx: PanelContext) {
  // Trailing: the read happens 2 s after the last event, so the agent's final write is always seen. The worktree list is
  // read first, in the same timer, so a worktree created just now is in the list before it is checked.
  const schedule = (id: string) => {
    clearTimeout(timers.get(id));
    timers.set(id, setTimeout(() => {
      timers.delete(id);
      // A failed list read still reads the worktree, as before the list was read here.
      void refreshWorktrees().then((list) => (list.some((w) => w.id === id) ? loadDash(id) : undefined), () => loadDash(id));
    }, DEBOUNCE_MS));
  };
  ctx.subscriptions.push(on('agent.status.changed', (e) => {
    if (e.workspaceListId) schedule(e.workspaceListId);
  }));
  ctx.subscriptions.push(on('workspace.changed', (e) => {
    const id = e.context?.workspaceId;
    if (id) schedule(id);
  }));
  ctx.subscriptions.push(on('workspace.created', (e) => {
    void refreshWorktrees();
    if (e.workspaceListId) schedule(e.workspaceListId);
  }));
  ctx.subscriptions.push(on('workspace.removed', () => void refreshWorktrees()));
  // The worker posts `signed` after a sign succeeds; the doc leaves the list without waiting for an event or Refresh.
  ctx.subscriptions.push(plugin.on('signed', (e) => void loadDash(e.id)));
  ctx.subscriptions.push(storage.onDidChange((c) => {
    if (c.key === INBOX) void reloadInbox();
  }));
  void reloadAll().catch((e: Error) => set(hint, e.message));
  return () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  };
}

// One pending item: a type badge, where it is (shortened), what it says in one line, its buttons, then any extra row.
function itemRow(label: string, tone: Tone, where: string, content: string, actions: OrcaNode[], extra: OrcaNode[] = []): OrcaNode {
  return (
    <Stack gap="xs">
      <Row gap="sm" align="center">
        <Badge tone={tone}>{label}</Badge>
        <Text muted truncate>{where}</Text>
      </Row>
      <Text truncate>{content}</Text>
      <Row gap="sm" align="center">{actions}</Row>
      {extra}
    </Stack>
  );
}

// Drops the docs/cto_jev/ and features/ prefixes, so a row reads as dashboard/SPEC.md:12.
const shortPath = (file: string) => file.replace(/^docs\/cto_jev\/(features\/)?/, '');

function signRow(w: Worktree, s: { path: string; name: string }, t: Tr): OrcaNode {
  return itemRow(t('簽核', 'Sign-off'), 'warning', shortPath(s.path), s.name,
    [<Button variant="outline" size="sm" onPress={guard(() => openSignoff(w.id, t))}>{t('打開簽核', 'Open sign-off')}</Button>]);
}

function commentRow(w: Worktree, kind: 'assumed' | 'leftForUser', f: Found, t: Tr): OrcaNode {
  const draft: ItemDraft = { kind, file: f.file, line: f.line, quote: f.text, text: '' };
  const n: Note = { id: w.id, key: keyOf(w.id, draft, null), mode: 'comment', taskId: null, draft };
  const R = REPLIES[langNow()];
  const wrong: Note = { ...n, key: `${n.key}|wrong`, prefix: R.wrong };
  const answers = kind === 'assumed'
    ? [
      <Button size="sm" onPress={guard(() => sendReply(w.id, draft, R.correct, t))}>{t('對', 'Correct')}</Button>,
      <Button size="sm" variant="outline" onPress={guard(() => openNote(wrong))}>{t('不對…', 'Wrong…')}</Button>,
    ]
    : [
      <Button size="sm" onPress={guard(() => sendReply(w.id, draft, R.fix, t))}>{t('要修', 'Fix it')}</Button>,
      <Button size="sm" variant="outline" onPress={guard(() => sendReply(w.id, draft, R.leave, t))}>{t('不用修', 'Leave it')}</Button>,
    ];
  const open = read(note)?.key;
  // Indented and bare `Assumed:` lines are what cto returns too; the badge already says Assumed.
  return itemRow(kind === 'assumed' ? t('假設', 'Assumed') : t('待決定', 'Decide'), 'neutral', `${shortPath(f.file)}:${f.line}`, f.text.replace(/^\s*(?:[-*]\s+)?(?:Assumed:\s*)?/, ''),
    [...answers, <Button variant="ghost" size="sm" onPress={guard(() => openNote(n))}>{t('留言', 'Comment')}</Button>],
    [open === n.key || open === wrong.key ? noteBox(read(note) as Note, t) : null]);
}

function manualRow(w: Worktree, m: ManualItem, done: boolean, t: Tr): OrcaNode {
  // The raw task line is what the worker finds again when the line has moved; `what` is the look text shown on the row.
  const draft: ItemDraft = { kind: 'manual', file: m.file, line: m.line, quote: m.task, text: '' };
  const comment: Note = { id: w.id, key: keyOf(w.id, draft, m.id), mode: 'comment', taskId: null, draft };
  const problem: Note = { ...comment, key: `${comment.key}|problem`, mode: 'problem', taskId: m.id };
  const open = read(note)?.key;
  const where = `${shortPath(m.file)}:${m.line}${m.where ? ` · ${m.where}` : ''}`;
  return itemRow(t('確認', 'Check'), 'accent', where, m.what, [
    <Button size="sm" disabled={done} onPress={guard(() => confirmManual(w.id, m.id, t))}>{t('確認', 'Confirm')}</Button>,
    <Button size="sm" variant="outline" onPress={guard(() => openNote(problem))}>{t('有問題', 'Problem')}</Button>,
    <Button size="sm" variant="ghost" onPress={guard(() => openNote(comment))}>{t('留言', 'Comment')}</Button>,
  ], [
    done ? <Text muted>{t('已確認，等 agent 做完這一輪', 'Confirmed; waiting for the agent to finish its turn')}</Text> : null,
    open === comment.key || open === problem.key ? noteBox(read(note) as Note, t) : null,
  ]);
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

// One worktree's group: sign-off and checks first, then Assumed and Decide in a Collapsible (four rows at most).
// `urgent` is what the header badge counts: everything but Assumed, which needs no action to move on.
function groupOf(w: Worktree, d: Dashboard, box: InboxItem[], t: Tr): { node: OrcaNode; urgent: number } {
  const p = d.pending ?? EMPTY;
  const top: OrcaNode[] = [
    ...p.signoff.map((s) => signRow(w, s, t)),
    ...p.manual.map((m) => manualRow(w, m, confirmPending(box, w.id, m.id), t)),
  ];
  const decide = waiting(box, w.id, p.leftForUser);
  const side: OrcaNode[] = [
    ...waiting(box, w.id, p.assumed).map((f) => commentRow(w, 'assumed', f, t)),
    ...decide.map((f) => commentRow(w, 'leftForUser', f, t)),
  ];
  const count = top.length + side.length;
  const more = side.length - SIDE_LIMIT;
  return {
    urgent: top.length + decide.length,
    node: (
      <Card>
        <Stack gap="sm">
          <Row justify="between" align="center" gap="sm">
            <Text weight="semibold" truncate>{w.name}</Text>
            <Text muted truncate>{`${w.branch ?? ''} · ${tr2(w.state, t)}`}</Text>
          </Row>
          {count === 0 ? <Text muted>{t('沒有待辦', 'Nothing waiting')}</Text> : null}
          {top.length > 0 ? <Text muted>{t('簽核與確認', 'Sign-off and checks')}</Text> : null}
          {top}
          {side.length > 0
            ? (
              <Collapsible title={`${t('假設與待決定', 'Assumed and decide')} · ${side.length}`} defaultOpen>
                <Stack gap="sm">
                  {side.slice(0, SIDE_LIMIT)}
                  {more > 0
                    ? <Button variant="ghost" size="sm" onPress={guard(() => openSignoff(w.id, t))}>{t(`還有 ${more} 項，在整頁檢視看全部`, `${more} more in the full view`)}</Button>
                    : null}
                </Stack>
              </Collapsible>
            )
            : null}
        </Stack>
      </Card>
    ),
  };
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

  const problems: OrcaNode[] = [];
  const groups: OrcaNode[] = [];
  let total = 0;
  for (const w of list) {
    const d = dash[w.id];
    // Every worktree keeps its branch and agent state, even before its data arrives or when it failed.
    const where = <Text muted truncate>{`${w.name} · ${w.branch ?? ''} · ${tr2(w.state, t)}`}</Text>;
    if (!d) {
      problems.push(where);
      continue;
    }
    if ('error' in d) {
      if (d.error === 'too_large') problems.push(<Callout tone="warning">{`${t('資料太大：', 'Data too large: ')}${w.name}`}</Callout>, where);
      if (d.error === 'failed') problems.push(<Callout tone="warning">{`${t('讀取失敗：', 'Could not read: ')}${w.name}${t('：', ': ')}${d.detail}`}</Callout>, where);
      continue;
    }
    if (!d.flow) continue;
    const g = groupOf(w, d, box, t);
    total += g.urgent;
    groups.push(g.node);
  }
  const others = list.filter((w) => {
    const d = dash[w.id];
    return d !== undefined && !('error' in d) && !d.flow;
  });

  const selDash = sel ? dash[sel] : undefined;

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="sm" align="center">
          <Heading level={2}>{t('待你處理', 'Waiting on you')}</Heading>
          <Badge tone="accent">{String(total)}</Badge>
        </Row>
        <IconButton icon="refresh" label={t('重新整理', 'Refresh')} onPress={guard(reloadAll)} />
      </Row>
      {read(hint) ? <Text muted>{read(hint)}</Text> : null}
      {problems}
      {groups}
      {problems.length + groups.length === 0
        ? (loading ? <Spinner label={t('讀取中', 'Loading')} /> : <EmptyState title={t('沒有待你處理的事', 'Nothing waiting on you')} />)
        : null}

      {others.length > 0 ? (
        <Collapsible title={t(`其他 ${others.length} 個 worktree 沒有用 cto`, `${others.length} other worktrees without cto`)} defaultOpen={false}>
          <Stack gap="sm">
            <List label={t('Worktree', 'Worktrees')}>
              {others.map((w) => (
                <ListItem
                  title={w.name}
                  description={`${w.branch ?? ''} · ${tr2(w.state, t)} · ${w.path.split(/[\\/]/).filter(Boolean).slice(-2).join('/')}`}
                  current={sel === w.id}
                  onPress={() => set(selected, w.id)}
                />
              ))}
            </List>
            {sel && selDash && !('error' in selDash) && !selDash.flow
              ? <Callout>{t('這個 worktree 沒有 docs/cto_jev/', 'This worktree has no docs/cto_jev/')}</Callout>
              : null}
          </Stack>
        </Collapsible>
      ) : null}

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
