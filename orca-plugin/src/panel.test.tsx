import assert from 'node:assert/strict';
import { mockHost, mount, test } from 'orca/testing';
import type { JsonValue } from 'orca/worker';
import * as panel from './panel';
import type { Dashboard, DataGetOutput, InboxItem, Worktree } from './protocol';

const SPEC = 'docs/cto_jev/features/a/SPEC.md';
const LINE = '- Assumed: X';
const FREE = { signoff: [], assumed: [], leftForUser: [], manual: [] };

const wt = (id: string, extra: Partial<Worktree> = {}): Worktree => ({
  id, name: `name-${id}`, branch: 'main', path: `C:/repo/${id}`, state: 'done', ...extra,
});
const dash = (extra: Record<string, unknown> = {}): Dashboard => ({
  schema: 1, node: 'node.exe', entry: 'cto.js', flow: true, root: 'R', branch: 'main', stage: 'build', lang: 'en',
  pending: FREE, handled: [], ...extra,
} as Dashboard);
const withPending = (pending: Partial<typeof FREE>) => dash({ pending: { ...FREE, ...pending } });
const assumed = { file: SPEC, line: 12, text: LINE };
const inboxItem = (extra: Partial<InboxItem> = {}): InboxItem => ({
  id: 'c1a2b3c4d', workspace: 'A', kind: 'assumed', file: SPEC, line: 12, quote: LINE, text: 'reply',
  createdAt: 1, sentAt: null, terminalId: null, terminalTitle: null, handled: null, ...extra,
});

type Call = { name: string; input: unknown };
type Opts = {
  worktrees?: Worktree[]; dashes?: Record<string, DataGetOutput>; inbox?: InboxItem[]; locale?: string;
  sent?: boolean; storage?: Record<string, JsonValue>;
  // The open request's answer; an error stands for the INDEX.md-missing case.
  openResult?: { ok: true } | { error: 'failed' | 'refused' };
  // What the worker would write to the inbox when an item is sent. The write goes straight into storage,
  // so the panel only sees it when it reads the inbox itself.
  landOnSend?: InboxItem;
  manualAnswer?: { ok: true; sent: boolean };
  // Set to true mid-test to make the worktrees request fail from then on.
  listFails?: { now: boolean };
};
// Each test mounts the panel against a mock host whose worker answers are recorded in `calls`.
function harness(o: Opts = {}) {
  const calls: Call[] = [];
  const list = o.worktrees ?? [wt('A'), wt('B')];
  const rec = (name: string, fn: (input: any) => unknown) => (input: unknown) => {
    calls.push({ name, input });
    return fn(input);
  };
  // The storage object is kept here so a send can write the inbox without going through the panel's onDidChange.
  const store: Record<string, unknown> = o.storage ?? { inbox: (o.inbox ?? []) as unknown as JsonValue };
  const host = mockHost({
    storage: store as Record<string, JsonValue>,
    results: { 'storage.get': (p: { key: string }) => ({ value: store[p.key] ?? null }) },
    requests: {
      worktrees: rec('worktrees', () => {
        if (o.listFails?.now) throw new Error('host call failed');
        return { worktrees: list };
      }),
      'data.get': rec('data.get', (i: { id: string }) => o.dashes?.[i.id] ?? dash()),
      'item.send': rec('item.send', () => {
        if (o.landOnSend) store.inbox = [o.landOnSend];
        return { ok: true, sent: o.sent ?? true };
      }),
      manual: rec('manual', () => o.manualAnswer ?? { ok: true, sent: true }),
      open: rec('open', () => o.openResult ?? { ok: true }),
      focus: rec('focus', () => ({ focused: true })),
    } as never,
  });
  const count = (name: string, id?: string) =>
    calls.filter((c) => c.name === name && (id === undefined || (c.input as { id?: string }).id === id)).length;
  const mounted = () => mount(panel, { host, locale: o.locale ?? 'en' });
  return { calls, count, mounted };
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

test('the waiting list shows pending items from every worktree, read with --pending', async () => {
  const h = harness({
    dashes: {
      A: withPending({ assumed: [assumed], signoff: [{ path: 'docs/cto_jev/features/a/CONCEPT.md', name: 'orders', status: 'draft', hash: 'h', text: '' }] }),
      B: withPending({ assumed: [{ file: 'docs/cto_jev/features/b/SPEC.md', line: 3, text: '- Assumed: Y' }] }),
    },
  });
  const p = await h.mounted();
  await p.settled();
  assert.ok(h.count('data.get') > 0);
  assert.equal(h.calls.filter((c) => c.name === 'data.get').every((c) => (c.input as { full: boolean }).full === false), true);
  assert.equal(p.findAll({ text: 'Open sign-off' }).length, 1);
  assert.ok(p.find({ text: 'orders' }));
  // The type badge says Assumed, so the row drops the "- Assumed:" prefix.
  assert.ok(p.find({ text: 'Y' }));
  assert.equal(p.findAll({ text: '- Assumed: Y' }).length, 0);
  assert.equal(p.findAll({ text: 'Comment' }).length, 2);
});

test('a worktree row shows its agent state in words', async () => {
  const p = await harness({ worktrees: [wt('A', { state: 'permission' })] }).mounted();
  await p.settled();
  assert.ok(p.find({ text: /Needs your reply/ }));
});

test('a comment on an Assumed line sends its file, line and quote with the typed text', async () => {
  const h = harness({ dashes: { A: withPending({ assumed: [assumed] }) }, worktrees: [wt('A')] });
  const p = await h.mounted();
  await p.settled();
  await p.press({ text: 'Comment' });
  await p.type({ label: 'Message' }, 'use the old rule');
  await p.press({ text: 'Send' });
  const sends = h.calls.filter((c) => c.name === 'item.send');
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].input, {
    id: 'A', item: { kind: 'assumed', file: SPEC, line: 12, quote: LINE, text: 'use the old rule' },
  });
});

// Sends one comment on the Assumed line; the worker answers `sent` and lands `landed` in the inbox.
async function sendOne(sent: boolean, landed: InboxItem) {
  const h = harness({ dashes: { A: withPending({ assumed: [assumed] }) }, worktrees: [wt('A')], sent, landOnSend: landed });
  const p = await h.mounted();
  await p.settled();
  assert.equal(p.findAll({ text: 'Comment' }).length, 1);
  await p.press({ text: 'Comment' });
  await p.type({ label: 'Message' }, 'use the old rule');
  await p.press({ text: 'Send' });
  assert.equal(h.count('item.send'), 1);
  return p;
}

test('after sent true the replies show the terminal the comment went to, and the line is no longer waiting', async () => {
  const p = await sendOne(true, inboxItem({ sentAt: 5, terminalId: 't1', terminalTitle: 'claude' }));
  assert.ok(p.find({ text: 'Sent to claude' }));
  assert.equal(p.findAll({ text: 'Comment' }).length, 0);
});

test('after sent false the replies say the comment waits for the agent to finish its turn', async () => {
  const p = await sendOne(false, inboxItem({ sentAt: null }));
  assert.ok(p.find({ text: 'Waiting for the agent to finish its turn' }));
  assert.equal(p.find({ text: /Sent to/ }), null);
});

test('manual confirm sends the task id with ok true', async () => {
  const manual = MANUAL;
  const h = harness({ dashes: { A: withPending({ manual: [manual] }) }, worktrees: [wt('A')] });
  const p = await h.mounted();
  await p.settled();
  await p.press({ text: 'Confirm' });
  const calls = h.calls.filter((c) => c.name === 'manual');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].input, { id: 'A', taskId: 'ORD-3', ok: true });
});

test('Open sign-off opens INDEX.md in that worktree and points to the cto view', async () => {
  const h = harness({
    dashes: { A: withPending({ signoff: [{ path: 'docs/cto_jev/features/a/CONCEPT.md', name: 'orders', status: 'draft', hash: 'h', text: '' }] }) },
    worktrees: [wt('A')],
  });
  const p = await h.mounted();
  await p.settled();
  await p.press({ text: 'Open sign-off' });
  const opens = h.calls.filter((c) => c.name === 'open');
  assert.equal(opens.length, 1);
  assert.deepEqual(opens[0].input, { id: 'A', file: 'docs/cto_jev/INDEX.md' });
  assert.ok(p.find({ text: 'Opened the full view' }));
});

test('a pending line the inbox already holds is not waiting; its status shows in the replies', async () => {
  const h = harness({
    dashes: { A: withPending({ assumed: [assumed] }) },
    inbox: [inboxItem({ sentAt: 5, terminalId: 't1', terminalTitle: 'claude' })],
    worktrees: [wt('A')],
  });
  const p = await h.mounted();
  await p.settled();
  assert.equal(p.findAll({ text: 'Comment' }).length, 0);
  assert.ok(p.find({ text: 'Sent to claude' }));
});

test('two lines with the same text keep their own sent mark', async () => {
  // Two identical lines at 12 and 20; the inbox holds the answer to line 20 only, so line 12 still waits.
  const h = harness({
    dashes: { A: withPending({ assumed: [assumed, { ...assumed, line: 20 }] }) },
    inbox: [inboxItem({ line: 20 })],
    worktrees: [wt('A')],
  });
  const p = await h.mounted();
  await p.settled();
  assert.equal(p.findAll({ text: 'Comment' }).length, 1, 'line 12 still waits');
});

test('a handled reply opens the file it was written to', async () => {
  const h = harness({
    inbox: [inboxItem({ handled: { where: 'a.md:3', at: '2026-12-10T00:00:00.000Z' } })],
    worktrees: [wt('A')],
  });
  const p = await h.mounted();
  await p.settled();
  await p.press({ text: 'Written to a.md:3' });
  const opens = h.calls.filter((c) => c.name === 'open');
  assert.equal(opens.length, 1);
  assert.deepEqual(opens[0].input, { id: 'A', file: 'a.md' });
});

test('events for one worktree within 1 s read it once, 2 s after the last event', async () => {
  const h = harness({ worktrees: [wt('A'), wt('B')] });
  const p = await h.mounted();
  await p.settled();
  assert.ok(h.count('data.get', 'A') > 0);
  const before = h.count('data.get', 'A');
  p.emit('workspace.changed', { context: { workspaceId: 'A', branch: 'main', displayName: 'x', terminals: [] } });
  await sleep(300);
  p.emit('agent.status.changed', { workspaceId: null, workspaceListId: 'A', paneKey: 'pane-1', state: 'working', receivedAt: 1 });
  await sleep(700);
  assert.equal(h.count('data.get', 'A'), before);
  await sleep(1100);
  // 2100 ms after the first event and 1800 ms after the second: a timer started by the first event would have fired.
  assert.equal(h.count('data.get', 'A'), before);
  await sleep(600);
  assert.equal(h.count('data.get', 'A'), before + 1);
});

test('an event still reads its worktree when the worktree list read fails', async () => {
  const listFails = { now: false };
  const h = harness({ worktrees: [wt('A')], listFails });
  const p = await h.mounted();
  await p.settled();
  const before = h.count('data.get', 'A');
  assert.ok(before > 0);
  listFails.now = true;
  p.emit('agent.status.changed', { workspaceId: null, workspaceListId: 'A', paneKey: 'pane-1', state: 'done', receivedAt: 1 });
  await sleep(2400);
  assert.ok(h.count('worktrees') > 1, 'the list read was tried and failed');
  assert.equal(h.count('data.get', 'A'), before + 1);
});

test('the title follows the worktree language: English and zh-TW', async () => {
  const en = await harness({ locale: 'en' }).mounted();
  await en.settled();
  assert.ok(en.find({ text: 'Waiting on you' }));
  const zh = await harness({ locale: 'zh-TW', dashes: { A: dash({ lang: 'zh-TW' }), B: dash({ lang: 'zh-TW' }) } }).mounted();
  await zh.settled();
  assert.ok(zh.find({ text: '待你處理' }));
  assert.equal(zh.find({ text: 'Waiting on you' }), null);
});

test('a schema other than 1 shows only the version message', async () => {
  const p = await harness({ dashes: { A: dash({ schema: 2 }) } }).mounted();
  await p.settled();
  assert.ok(p.find({ text: 'cto and the plugin versions differ; update both' }));
  assert.equal(p.find({ text: 'Waiting on you' }), null);
});

test('cto not found shows only the message and a retry button', async () => {
  const p = await harness({ dashes: { A: { error: 'cto_not_found', detail: 'x' }, B: { error: 'cto_not_found', detail: 'x' } } }).mounted();
  await p.settled();
  assert.ok(p.find({ text: 'Orca cannot find cto. Check that cto is on PATH.' }));
  assert.ok(p.find({ text: 'Retry' }));
  assert.equal(p.find({ text: 'Waiting on you' }), null);
});

test('a worktree without docs/cto_jev/ says so when selected', async () => {
  const p = await harness({ dashes: { B: dash({ flow: false }) }, worktrees: [wt('A'), wt('B', { branch: 'feat-b' })] }).mounted();
  await p.settled();
  // The worktrees without cto sit in a Collapsible that starts closed, so open it first.
  await p.toggle({ text: /other worktrees without cto/ });
  await p.press({ text: /feat-b/ });
  assert.ok(p.find({ text: 'This worktree has no docs/cto_jev/' }));
});

const MANUAL = { id: 'ORD-3', feature: 'orders', file: 'docs/cto_jev/features/orders/SPEC.md', line: 9, what: 'Check the page', where: null, task: '  - [ ] ORD-3 Check the page (files: src/orders/)' };
const manualInbox = (text: string, handled: InboxItem['handled'] = null) =>
  inboxItem({ kind: 'manual', file: null, line: null, quote: null, text, handled });

test('a problem report on a manual item does not count as a confirm: Confirm stays on and the row never says Confirmed', async () => {
  const h = harness({
    dashes: { A: withPending({ manual: [MANUAL] }) }, worktrees: [wt('A')],
    inbox: [manualInbox('ORD-3 manual 有問題：too crowded')],
  });
  const p = await h.mounted();
  await p.settled();
  assert.equal(h.count('data.get', 'A') > 0, true);
  assert.equal(p.find({ text: 'Confirmed; waiting for the agent to finish its turn' }), null);
  await p.press({ text: 'Confirm' });
  assert.equal(h.count('manual'), 1);
});

test('an unhandled confirm disables Confirm and says Confirmed; once handled both buttons work again', async () => {
  const pending = harness({ dashes: { A: withPending({ manual: [MANUAL] }) }, worktrees: [wt('A')], inbox: [manualInbox('ORD-3 manual confirmed')] });
  const p1 = await pending.mounted();
  await p1.settled();
  assert.ok(p1.find({ text: 'Confirmed; waiting for the agent to finish its turn' }));
  assert.equal(p1.find({ text: 'Confirm' })?.disabled, true);
  assert.equal(p1.find({ text: 'Problem' })?.disabled, false);

  const done = harness({
    dashes: { A: withPending({ manual: [MANUAL] }) }, worktrees: [wt('A')],
    inbox: [manualInbox('ORD-3 manual confirmed', { where: 'SPEC.md:9', at: '2026-12-10T00:00:00.000Z' })],
  });
  const p2 = await done.mounted();
  await p2.settled();
  assert.equal(p2.find({ text: 'Confirmed; waiting for the agent to finish its turn' }), null);
  assert.equal(p2.find({ text: 'Confirm' })?.disabled, false);
  await p2.press({ text: 'Confirm' });
  assert.equal(done.count('manual'), 1);
});

test('when open fails, the sign-off button says how to create INDEX.md', async () => {
  const h = harness({
    dashes: { A: withPending({ signoff: [{ path: 'docs/cto_jev/features/a/CONCEPT.md', name: 'orders', status: 'draft', hash: 'h', text: '' }] }) },
    worktrees: [wt('A')],
    openResult: { error: 'failed' },
  });
  const p = await h.mounted();
  await p.settled();
  await p.press({ text: 'Open sign-off' });
  assert.equal(h.count('open'), 1);
  assert.ok(p.find({ text: 'Run `cto brief` in this worktree to create INDEX.md' }));
  assert.equal(p.find({ text: 'Orca could not open this file' }), null);
});

test('two worktrees each with a draft CONCEPT show two sign-off groups, and each button opens its own worktree', async () => {
  const sign = (n: string) => [{ path: `docs/cto_jev/features/${n}/CONCEPT.md`, name: n, status: 'draft', hash: 'h', text: '' }];
  const h = harness({
    dashes: { A: withPending({ signoff: sign('orders') }), B: withPending({ signoff: sign('billing') }) },
    worktrees: [wt('A'), wt('B')],
  });
  const p = await h.mounted();
  await p.settled();
  const buttons = p.findAll({ text: 'Open sign-off' });
  assert.equal(buttons.length, 2);
  assert.ok(p.find({ text: 'orders' }));
  assert.ok(p.find({ text: 'billing' }));
  await p.press(buttons[1]);
  assert.equal(h.count('open', 'B'), 1);
  assert.equal(h.count('open', 'A'), 0);
  await p.press(buttons[0]);
  assert.equal(h.count('open', 'A'), 1);
});

// Walks the drawn tree: every control's type, and each button's label.
type Node = { type: string; props?: Record<string, unknown>; children?: (Node | string)[] };
function collect(node: Node | string | null | undefined, types: Set<string>, labels: string[]) {
  if (!node || typeof node === 'string') return;
  types.add(node.type);
  if (node.type === 'Button') labels.push((node.children ?? []).filter((c) => typeof c === 'string').join(''));
  if (node.type === 'IconButton') labels.push(String(node.props?.label ?? ''));
  for (const c of node.children ?? []) collect(c, types, labels);
}
const KNOWN_BUTTONS = ['打開簽核', 'Open sign-off', '留言', 'Comment', '送出', 'Send', '確認', 'Confirm', '有問題', 'Problem',
  '前往', 'Go', '重新整理', 'Refresh', '重試', 'Retry'];
const WRITTEN = /^(已寫到|Written to) /;
const NO_EDIT = ['Switch', 'Checkbox', 'Select', 'Textarea', 'Slider', 'RadioGroup', 'Tabs', 'Table', 'Tree', 'Toolbar'];

test('every drawn button is one the Constraints allow, and nothing ticks or edits a file', async () => {
  const h = harness({
    dashes: { A: withPending({ signoff: [{ path: 'docs/cto_jev/features/a/CONCEPT.md', name: 'orders', status: 'draft', hash: 'h', text: '' }], assumed: [assumed], manual: [MANUAL] }), B: dash({ flow: false }) },
    worktrees: [wt('A', { state: 'permission' }), wt('B')],
    inbox: [
      inboxItem({ handled: { where: 'a.md:3', at: '2026-12-10T00:00:00.000Z' } }),
      inboxItem({ id: 'c2', sentAt: 5, terminalId: 't1', terminalTitle: 'claude', text: 'other' }),
    ],
  });
  const p = await h.mounted();
  await p.settled();
  const types = new Set<string>();
  const labels: string[] = [];
  collect(p.tree() as Node | null, types, labels);
  // Positive control: the walk really saw the buttons, so the checks below are not vacuous.
  assert.ok(types.has('Button'));
  assert.ok(labels.length >= 6);
  for (const label of labels) assert.ok(KNOWN_BUTTONS.includes(label) || WRITTEN.test(label), `unexpected button: ${label}`);
  for (const forbidden of NO_EDIT) assert.equal(types.has(forbidden), false, `${forbidden} is drawn`);
});

test('a comment on a manual row sends the task line text as its quote', async () => {
  const h = harness({ dashes: { A: withPending({ manual: [MANUAL] }) }, worktrees: [wt('A')] });
  const p = await h.mounted();
  await p.settled();
  await p.press({ text: 'Comment' });
  await p.type({ label: 'Message' }, 'check the copy');
  await p.press({ text: 'Send' });
  const sends = h.calls.filter((c) => c.name === 'item.send');
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].input, {
    id: 'A', item: { kind: 'manual', file: MANUAL.file, line: MANUAL.line, quote: MANUAL.task, text: 'check the copy' },
  });
});

test('a later successful send clears the hint a refused send left', async () => {
  const h = harness({ dashes: { A: withPending({ assumed: [assumed] }) }, worktrees: [wt('A')] });
  const p = await h.mounted();
  await p.settled();
  await p.press({ text: 'Comment' });
  await p.press({ text: 'Send' });
  assert.equal(h.count('item.send'), 0);
  assert.ok(p.find({ text: 'Not sent: unknown worktree, or the text is empty' }));
  await p.type({ label: 'Message' }, 'ok');
  await p.press({ text: 'Send' });
  assert.equal(h.count('item.send'), 1);
  assert.equal(p.find({ text: 'Not sent: unknown worktree, or the text is empty' }), null);
});

test('a later successful action clears the sign-off hint', async () => {
  const h = harness({
    dashes: { A: withPending({ signoff: [{ path: 'docs/cto_jev/features/a/CONCEPT.md', name: 'orders', status: 'draft', hash: 'h', text: '' }], assumed: [assumed] }) },
    worktrees: [wt('A')],
  });
  const p = await h.mounted();
  await p.settled();
  await p.press({ text: 'Open sign-off' });
  assert.equal(h.count('open'), 1);
  assert.ok(p.find({ text: 'Opened the full view' }));
  await p.press({ text: 'Comment' });
  await p.type({ label: 'Message' }, 'x');
  await p.press({ text: 'Send' });
  assert.equal(h.count('item.send'), 1);
  assert.equal(p.find({ text: 'Opened the full view' }), null);
});

test('English callouts put a colon and a space between the label and the worktree name', async () => {
  const p = await harness({ worktrees: [wt('A')], dashes: { A: { error: 'too_large', detail: 'name-A' } } }).mounted();
  await p.settled();
  assert.ok(p.find({ text: 'Data too large: name-A' }));
  assert.equal(p.find({ text: /：/ }), null);
});

// Every Collapsible's title and starting state in the drawn tree (the title is a prop, so find({ text }) does not see it).
function collapsibles(p: { tree(): unknown }): { title: string; defaultOpen: unknown }[] {
  const out: { title: string; defaultOpen: unknown }[] = [];
  const walk = (node: Node | string | null | undefined) => {
    if (!node || typeof node === 'string') return;
    if (node.type === 'Collapsible') out.push({ title: String(node.props?.title ?? ''), defaultOpen: node.props?.defaultOpen });
    for (const c of node.children ?? []) walk(c);
  };
  walk(p.tree() as Node | null);
  return out;
}
// Every Badge's label in the drawn tree, in order.
function badgeLabels(node: Node | string | null | undefined, out: string[] = []): string[] {
  if (!node || typeof node === 'string') return out;
  if (node.type === 'Badge') out.push((node.children ?? []).filter((c) => typeof c === 'string').join(''));
  for (const c of node.children ?? []) badgeLabels(c, out);
  return out;
}
const rows = (n: number, file: string, kind: string) =>
  Array.from({ length: n }, (_, i) => ({ file, line: 10 + i, text: `- ${kind}: ${i}` }));

test('a worktree with 6 Assumed and 5 Decide lists four rows, each with a type badge, and says 7 more in zh-TW', async () => {
  const h = harness({
    locale: 'zh-TW',
    worktrees: [wt('A')],
    dashes: { A: dash({ lang: 'zh-TW', pending: { ...FREE, assumed: rows(6, SPEC, 'Assumed'), leftForUser: rows(5, SPEC, 'P2') } }) },
  });
  const p = await h.mounted();
  await p.settled();
  assert.ok(h.count('data.get', 'A') > 0);
  assert.equal(p.findAll({ text: '留言' }).length, 4);
  const labels = badgeLabels(p.tree() as Node | null);
  assert.equal(labels.filter((l) => l === '假設' || l === '待決定').length, 4);
  assert.ok(p.find({ text: '還有 7 項，在整頁檢視看全部' }));
});

test('the more line reads "N more in the full view" in English', async () => {
  const h = harness({
    worktrees: [wt('A')],
    dashes: { A: withPending({ assumed: rows(6, SPEC, 'Assumed'), leftForUser: rows(5, SPEC, 'P2') }) },
  });
  const p = await h.mounted();
  await p.settled();
  assert.ok(h.count('data.get', 'A') > 0);
  assert.ok(p.find({ text: '7 more in the full view' }));
});

test('Correct sends the fixed reply for an Assumed row; a Decide row has Fix it, Leave it and Comment', async () => {
  const decide = { file: 'docs/cto_jev/features/a/REVIEW.md', line: 9, text: '  - P3 pick one' };
  const h = harness({ worktrees: [wt('A')], dashes: { A: withPending({ assumed: [assumed], leftForUser: [decide] }) } });
  const p = await h.mounted();
  await p.settled();
  assert.ok(h.count('data.get', 'A') > 0);
  assert.ok(p.find({ text: 'Wrong…' }));
  assert.ok(p.find({ text: 'Fix it' }) && p.find({ text: 'Leave it' }));
  assert.equal(p.findAll({ text: 'Comment' }).length, 2, 'both rows keep their comment');
  await p.press({ text: 'Correct' });
  await p.press({ text: 'Leave it' });
  assert.deepEqual(h.calls.filter((c) => c.name === 'item.send').map((c) => c.input), [
    { id: 'A', item: { kind: 'assumed', file: assumed.file, line: assumed.line, quote: assumed.text, text: 'Correct as written' } },
    { id: 'A', item: { kind: 'leftForUser', file: decide.file, line: decide.line, quote: decide.text, text: 'Leave it: accept it as is and note that in REVIEW.md' } },
  ]);
});

test('Wrong… opens a box and sends the correction after the fixed prefix', async () => {
  const h = harness({ worktrees: [wt('A')], dashes: { A: withPending({ assumed: [assumed] }) } });
  const p = await h.mounted();
  await p.settled();
  assert.ok(h.count('data.get', 'A') > 0);
  await p.press({ text: 'Wrong…' });
  await p.type({ label: 'Message' }, 'use B');
  await p.press({ text: 'Send' });
  const sent = h.calls.filter((c) => c.name === 'item.send');
  assert.equal(sent.length, 1);
  assert.equal((sent[0].input as { item: { text: string } }).item.text, 'Wrong; it should be: use B');
});

test('the more line opens the full view of its worktree', async () => {
  const h = harness({
    worktrees: [wt('A')],
    dashes: { A: withPending({ assumed: rows(6, SPEC, 'Assumed'), leftForUser: rows(5, SPEC, 'P2') }) },
  });
  const p = await h.mounted();
  await p.settled();
  await p.press({ text: '7 more in the full view' });
  assert.deepEqual(h.calls.filter((c) => c.name === 'open').map((c) => c.input), [{ id: 'A', file: 'docs/cto_jev/INDEX.md' }]);
  assert.ok(p.find({ text: 'Opened the full view' }));
});

test('the worktrees without cto sit in one Collapsible that starts closed and lists them when opened', async () => {
  const h = harness({
    worktrees: [wt('A'), wt('B', { branch: 'feat-b' }), wt('C', { branch: 'feat-c', path: 'C:\\repo\\.worktrees\\C' })],
    dashes: { B: dash({ flow: false }), C: dash({ flow: false }) },
  });
  const p = await h.mounted();
  await p.settled();
  assert.ok(h.count('data.get', 'B') > 0);
  // The mock draws a closed Collapsible's children too (a finder sees feat-b before the toggle), so the starting state is checked on the prop.
  assert.deepEqual(collapsibles(p).find((c) => c.title === '2 other worktrees without cto')?.defaultOpen, false);
  await p.toggle({ text: /other worktrees without cto/ });
  assert.ok(p.find({ text: /feat-b/ }));
  assert.ok(p.find({ text: /feat-c/ }));
  // DASH-61: Orca names repeat across projects, so each row ends with the last two folders of its path.
  assert.ok(p.find({ text: /feat-b · .* · repo\/B$/ }));
  assert.ok(p.find({ text: /feat-c · .* · \.worktrees\/C$/ }), 'a Windows path splits on backslashes too');
});

test('the header badge leaves out Assumed: sign-offs, checks and Decide items of every flow worktree', async () => {
  const sign = [{ path: 'docs/cto_jev/features/a/CONCEPT.md', name: 'orders', status: 'draft', hash: 'h', text: '' }];
  const h = harness({
    worktrees: [wt('A'), wt('B')],
    dashes: {
      A: withPending({ signoff: sign, assumed: [assumed, { file: SPEC, line: 13, text: '- Assumed: Z' }] }),
      B: withPending({
        assumed: [{ file: 'docs/cto_jev/features/b/SPEC.md', line: 3, text: '- Assumed: Y' }, { file: 'docs/cto_jev/features/b/SPEC.md', line: 4, text: '- Assumed: W' }],
        leftForUser: [{ file: 'docs/cto_jev/features/b/REVIEW.md', line: 9, text: '- pick one' }],
      }),
    },
  });
  const p = await h.mounted();
  await p.settled();
  assert.ok(h.count('data.get', 'B') > 0);
  // The badge comes first in the tree; group labels follow it.
  assert.equal(badgeLabels(p.tree() as Node | null)[0], '2');
});

test('each row shows its file and line with docs/cto_jev/ and features/ removed', async () => {
  const h = harness({ worktrees: [wt('A')], dashes: { A: withPending({ assumed: [assumed] }) } });
  const p = await h.mounted();
  await p.settled();
  assert.ok(h.count('data.get', 'A') > 0);
  assert.ok(p.find({ text: 'a/SPEC.md:12' }));
  assert.equal(p.find({ text: 'docs/cto_jev/features/a/SPEC.md:12' }), null);
});

test('indented Assumed and a bare Assumed line lose the prefix too, as the dash line does', async () => {
  const h = harness({
    worktrees: [wt('A')],
    dashes: { A: withPending({ assumed: [
      { file: SPEC, line: 12, text: '  - Assumed: X' },
      { file: SPEC, line: 13, text: 'Assumed: Y' },
      { file: SPEC, line: 14, text: '- Assumed: Z' },
    ] }) },
  });
  const p = await h.mounted();
  await p.settled();
  assert.ok(h.count('data.get', 'A') > 0);
  assert.ok(p.find({ text: 'X' }));
  assert.ok(p.find({ text: 'Y' }));
  assert.ok(p.find({ text: 'Z' }));
  assert.equal(p.findAll({ text: /Assumed:/ }).length, 0);
});

test('a worktree whose data is not loaded or failed keeps its name, branch and agent state', async () => {
  const h = harness({
    worktrees: [wt('A', { branch: 'feat-a', state: 'permission' }), wt('B', { branch: 'feat-b', state: 'working' })],
    dashes: { A: { error: 'too_large', detail: 'big' }, B: { error: 'failed', detail: 'boom' } },
  });
  const p = await h.mounted();
  await p.settled();
  assert.ok(h.count('data.get', 'B') > 0);
  assert.ok(p.find({ text: /name-A · feat-a · Needs your reply/ }));
  assert.ok(p.find({ text: /name-B · feat-b · Working/ }));
});

test('a signed notice from the worker drops that doc at once, without an event or Refresh', async () => {
  const h = harness({ worktrees: [wt('A')], dashes: { A: withPending({ assumed: [assumed] }) } });
  const p = await h.mounted();
  await p.settled();
  assert.ok(h.count('data.get', 'A') > 0);
  const before = h.count('data.get', 'A');
  await p.post('signed', { id: 'A' });
  await p.settled();
  assert.equal(h.count('data.get', 'A'), before + 1);
});

test('a worktree created after the panel opened is read after its first event', async () => {
  const list = [wt('A')];
  const h = harness({ worktrees: list });
  const p = await h.mounted();
  await p.settled();
  assert.ok(h.count('data.get', 'A') > 0);
  list.push(wt('C'));
  await p.emit('workspace.created', { workspaceListId: 'C', workspaceId: null, paneKey: null } as never);
  await sleep(2300);
  assert.ok(h.count('data.get', 'C') > 0, 'the worktree list is read first, so the new id is known when the read runs');
});
