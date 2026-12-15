// Contract between the worker, the sidebar panel and the custom editor. The dashboard types follow
// `cto dashboard --json` (src/dashboard.ts, schema 1); change both together.

declare module 'orca' {
  interface PluginRequests {
    worktrees: { input: Record<string, never>; output: WorktreesOutput }
    'data.get': { input: DataGetInput; output: DataGetOutput }
    sign: { input: SignInput; output: SignOutput }
    'item.send': { input: ItemSendInput; output: ItemSendOutput }
    manual: { input: ManualInput; output: ItemSendOutput }
    'shot.read': { input: ShotReadInput; output: ShotReadOutput }
    open: { input: OpenInput; output: OpenOutput }
    focus: { input: FocusInput; output: FocusOutput }
  }
  interface PluginPanelEvents {
    // The worker posts it after a sign succeeds, so the sidebar drops the doc from its list at once.
    signed: { id: string }
  }
}

export type Lang = 'zh-TW' | 'en'
export type WorktreeState = 'working' | 'permission' | 'done' | 'active' | 'inactive'
export type Worktree = { id: string; name: string; branch: string | null; path: string; state: WorktreeState }

export type WorktreesOutput = { worktrees: Worktree[] }

// `cto dashboard --json` (full mode). `--pending` fills only the fields shared with `pending` and `handled`.
export type Section = { heading: string; line: number; text: string; quote: string | null }
export type Doc = { path: string; status: string | null; sections: Section[] }
export type SignoffChange = { heading: string; change: 'added' | 'changed' | 'removed'; added: string[]; removed: string[] }
export type SignoffSummary = { previous: boolean; changes: SignoffChange[]; headings: string[]; assumed: string[] }
// summary is absent from a cto older than this plugin (DASH-63); the card then shows only Show all.
export type SignoffDraft = { path: string; name: string; status: string; hash: string; text: string; summary?: SignoffSummary }
export type Found = { file: string; line: number; text: string }
export type ManualItem = { id: string; feature: string; file: string; line: number; what: string; where: string | null; task: string }
export type DashboardPending = { signoff: SignoffDraft[]; assumed: Found[]; leftForUser: Found[]; manual: ManualItem[] }
export type Handled = { id: string; where: string; at: string }
export type Page = { id: string; line: number; text: string; features: string[] }
export type Component = {
  name: string; path: string; story: string | null; line: number; quote: string | null; usedBy: string[]; plannedBy: string[]; shots: string[]
}
export type TaskState = 'ready' | 'blocked' | 'parent' | 'done'
export type TaskView = {
  id: string; text: string; done: boolean; priority: string | null; accept: string | null; file: string; line: number; state: TaskState
}
// The FeatureRow fields from src/flow.ts come along as well; only the ones the views read are typed here.
export type FeatureView = {
  slug: string; purpose: string; status: 'planned' | 'active' | 'done'; code: string[]
  concept: Doc | null; pages: string[]; components: string[]; tasks: TaskView[]
}
export type Shot = {
  name: string; task: string; round: number
  urls: { n: number; url: string; files: { path: string; width: number; bytes: number }[] }[]
}
export type Dashboard = {
  schema: number; node: string; entry: string; flow: boolean; root: string | null; branch: string | null
  stage?: 'prototype' | 'build'; lang?: Lang; pending?: DashboardPending; handled?: Handled[]
  docs?: { product: Doc | null; architecture: Doc | null; ux: Doc | null; design: Doc | null }
  pages?: Page[]; components?: Component[]; features?: FeatureView[]; shotsDir?: string; screenshots?: Shot[]; issues?: string[]
}

export type DataGetInput = { id: string; full: boolean }
export type DataGetOutput = Dashboard | { error: 'cto_not_found' | 'too_large' | 'failed'; detail: string }

export type SignInput = { id: string; path: string; hash: string }
export type SignOutput = { ok: true } | { error: 'refused' | 'changed' | 'failed'; detail: string }

// The inbox (`orca.storage` key `inbox`), shared with the panel, which reads it to show what was sent.
export type InboxKind = 'comment' | 'assumed' | 'leftForUser' | 'manual'
export type InboxHandled = { where: string; at: string }
export type InboxItem = {
  id: string; workspace: string; kind: InboxKind; file: string | null; line: number | null; quote: string | null; text: string
  createdAt: number; sentAt: number | null; terminalId: string | null; terminalTitle: string | null; handled: InboxHandled | null
}
export type ItemDraft = { kind: InboxKind; file: string | null; line: number | null; quote: string | null; text: string }
export type ItemSendInput = { id: string; item: ItemDraft }
// The fixed replies of the answer buttons, the same in the sidebar and the full view. `wrong` is followed by the user's text.
// The worker's message tells the agent what to do with any reply, so these need no rule of their own.
export const REPLIES: Record<Lang, { correct: string; wrong: string; fix: string; leave: string }> = {
  en: {
    correct: 'Correct as written',
    wrong: 'Wrong; it should be: ',
    fix: 'Fix it: add a task to TASKS.md',
    leave: 'Leave it: accept it as is and note that in REVIEW.md',
  },
  'zh-TW': {
    correct: '對，照這條做',
    wrong: '不對，改成：',
    fix: '要修：在 TASKS.md 加一個 task',
    leave: '不用修：接受現狀，在 REVIEW.md 註明',
  },
};
export type ItemSendOutput = { ok: true; sent: boolean } | { error: 'refused' }
export type ManualInput = { id: string; taskId: string; ok: boolean; text?: string }

export type ShotReadInput = { id: string; path: string }
export type ShotReadOutput = { dataUrl: string } | { error: 'refused' | 'too_large'; path: string }

export type OpenInput = { id: string; file: string }
export type OpenOutput = { ok: true } | { error: 'refused' | 'failed' }

export type FocusInput = { terminalId: string }
export type FocusOutput = { focused: boolean }

/**
 * Which of a file's same-text lines are already answered, in the sidebar and the full view: each answer, in order, takes the
 * not yet taken line nearest the line it was sent from (lines move when the agent rewrites the ones above). Returns the
 * index in `lines` of each answered line, mapped to the index of its answer.
 * shortcut: once one of two same-text lines is rewritten or deleted, an answer to it can land on the other; upgrade if that is reported.
 */
export function answeredLines(lines: number[], sentFrom: (number | null)[]): Map<number, number> {
  const taken = new Map<number, number>();
  sentFrom.forEach((from, a) => {
    let best = -1;
    lines.forEach((l, i) => {
      if (taken.has(i)) return;
      if (best < 0 || Math.abs(l - (from ?? l)) < Math.abs(lines[best] - (from ?? lines[best]))) best = i;
    });
    if (best >= 0) taken.set(best, a);
  });
  return taken;
}
