import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadBrain, loadConfig } from './brain.js';
import { flowIssues, pagesUnder } from './brief.js';
import { componentUsage, designDocPath, type ComponentUse } from './components.js';
import { docStatus, featureIndex, FLOW_DIR, loadTasks, openTasks, type FeatureRow, type Task } from './flow.js';
import { detectLang, type Lang } from './i18n.js';
import { LEFT_ITEM, LEFT_START, reviewSections } from './metrics.js';
import { docHash, docName } from './signoff.js';
import { isManualAccept, lookText } from './turn.js';

// `cto dashboard --json` data: what the Orca plugin and the cto view show. Read-only: no file is written, Jev is not
// called, INDEX.md is not refreshed. A part that cannot be read goes empty and is named in `issues`; the rest still prints.

const SCHEMA = 1;
const DOC_CHARS = 20_000;
const DATE = /\d{4}-\d{2}-\d{2}/;
// metrics.ts keeps these two private; they are the test parseReviews uses to pick a dated, counted section. Keep in step.
const COUNT_LINE = /^\s*- (?:Round \d+|第\s*\d+\s*輪)/;
const SHOT_DIR = /^(.+)-(\d+)$/;
const SHOT_URL = /^(\d+)\s+(\S+)/;
const SHOT_PNG = /^(\d+)-(\d+)\.png$/;

type Stage = 'prototype' | 'build';
export interface Section { heading: string; line: number; text: string }
export interface Doc { path: string; status: string | null; sections: Section[] }
export interface Draft { path: string; name: string; status: string; hash: string; text: string }
export interface Found { file: string; line: number; text: string }
export interface Manual { id: string; feature: string; file: string; line: number; what: string; where: string | null }
export interface Pending { signoff: Draft[]; assumed: Found[]; leftForUser: Found[]; manual: Manual[] }
export interface Handled { id: string; where: string; at: string }
export interface Shot { name: string; task: string; round: number; urls: { n: number; url: string; files: { path: string; width: number; bytes: number }[] }[] }
export interface Page { id: string; line: number; text: string; features: string[] }
export interface Component { name: string; path: string; story: string | null; line: number; usedBy: string[]; plannedBy: string[]; shots: string[] }
export interface Feature extends FeatureRow {
  concept: Doc | null;
  pages: string[];
  components: string[];
  tasks: { id: string; text: string; done: boolean; priority: string | null; accept: string | null; file: string; line: number; state: string }[];
}
export interface Dashboard {
  schema: number; node: string; entry: string; flow: boolean; root: string | null; branch: string | null;
  stage?: Stage; lang?: Lang; pending?: Pending; handled?: Handled[];
  docs?: { product: Doc | null; architecture: Doc | null; ux: Doc | null; design: Doc | null };
  pages?: Page[]; components?: Component[]; features?: Feature[]; shotsDir?: string; screenshots?: Shot[]; issues?: string[];
}

const conceptOf = (slug: string) => `${FLOW_DIR}/features/${slug}/CONCEPT.md`;

/** The cto shots folder of one worktree. Outside .git, so the agent's Write and shell can reach it. `.native` turns a Windows 8.3 short path into the long one, so every spelling of the root hashes alike. */
export const shotsDir = (root: string) =>
  join(tmpdir(), 'cto-shots', createHash('sha256').update(realpathSync.native(root)).digest('hex').slice(0, 12));

function gitInfo(cwd: string): { root: string; branch: string | null } | undefined {
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try { return { root: git('rev-parse', '--show-toplevel'), branch: git('branch', '--show-current') || null }; }
  catch { return undefined; }
}

/** undefined when the file is absent. Any other read error propagates, so the part that reads it can name the field. */
function readOpt(root: string, rel: string): string | undefined {
  try { return readFileSync(join(root, rel), 'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
}

const clip = (s: string) => (s.length > DOC_CHARS ? `${s.slice(0, DOC_CHARS)}…` : s);
const docFrom = (path: string, text: string, status = true): Doc => ({
  path,
  status: status ? docStatus(text) : null,
  sections: reviewSections(text).map((s) => ({ heading: s.heading, line: s.start, text: clip(s.lines.join('\n').trim()) })),
});
const docAt = (root: string, path: string, status = true): Doc | null => {
  const text = readOpt(root, path);
  return text === undefined ? null : docFrom(path, text, status);
};

/** Sign-off docs still draft. A missing Status line is an issue and is not listed; UX.md counts only in build. */
function signoffDrafts(root: string, stage: Stage, rows: FeatureRow[], issues: string[]): Draft[] {
  const paths = [
    `${FLOW_DIR}/PRODUCT.md`,
    `${FLOW_DIR}/ARCHITECTURE.md`,
    ...rows.map((row) => conceptOf(row.slug)),
    ...(stage === 'build' ? [`${FLOW_DIR}/UX.md`] : []),
  ];
  return paths.flatMap((path): Draft[] => {
    const text = readOpt(root, path);
    if (text === undefined) return [];
    const status = docStatus(text);
    if (status === 'missing') issues.push(`${path}: no Status line`);
    return status === 'draft' ? [{ path, name: docName(path), status, hash: docHash(root, path), text }] : [];
  });
}

/** `Assumed:` lines (after a list marker and indent) in the docs still open. CONCEPT is skipped in prototype. */
function assumedLines(root: string, stage: Stage, rows: FeatureRow[]): Found[] {
  const open = rows.filter((row) => row.status !== 'done');
  const files = [
    `${FLOW_DIR}/PRODUCT.md`,
    `${FLOW_DIR}/ARCHITECTURE.md`,
    `${FLOW_DIR}/UX.md`,
    ...open.flatMap((row) => [...(stage === 'build' ? [conceptOf(row.slug)] : []), `${FLOW_DIR}/features/${row.slug}/SPEC.md`]),
  ];
  return files.flatMap((file) => (readOpt(root, file) ?? '').split(/\r?\n/).flatMap((text, i) =>
    text.trimStart().replace(/^- /, '').startsWith('Assumed:') ? [{ file, line: i + 1, text }] : []));
}

/** `Left for the user` items of each feature's last dated review section, read as parseReviews reads them. */
function leftForUser(root: string, rows: FeatureRow[]): Found[] {
  return rows.flatMap((row) => {
    const file = `${FLOW_DIR}/features/${row.slug}/REVIEW.md`;
    const last = reviewSections(readOpt(root, file) ?? '')
      .filter((s) => DATE.test(s.heading) && s.lines.some((l) => COUNT_LINE.test(l)))
      .at(-1);
    if (!last) return [];
    let inLeft = false;
    return last.lines.flatMap((l, i) => {
      if (LEFT_START.test(l)) { inLeft = true; return []; }
      if (!inLeft || l.trim() === '') return [];
      // A column-0 line that is not a bullet ends the list; blank lines do not.
      if (!/^\s/.test(l) && !/^-\s/.test(l)) { inLeft = false; return []; }
      return LEFT_ITEM.test(l) ? [{ file, line: last.start + 1 + i, text: l }] : [];
    });
  });
}

/** Unchecked tasks whose acceptance is manual. ` @ ` splits what to look at from where; the last one wins. */
function manualItems(tasks: Task[]): Manual[] {
  return tasks.filter((t) => !t.done && isManualAccept(t.accept)).map((t) => {
    const s = lookText(t);
    const at = s.lastIndexOf(' @ ');
    return { id: t.id, feature: t.feature, file: t.file, line: t.line, what: at < 0 ? s : s.slice(0, at), where: at < 0 ? null : s.slice(at + 3).trim() };
  });
}

/** Each folder under the shots dir: `<task id>-<round>`, with its urls.txt (`<n> <url>` lines) and the `<n>-<width>.png` files. */
function screenshots(root: string): Shot[] {
  const dir = shotsDir(root);
  let names: string[];
  try { names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; }
  return names.flatMap((name): Shot[] => {
    const m = SHOT_DIR.exec(name);
    if (!m) return [];
    const folder = join(dir, name);
    const pngs = readdirSync(folder).filter((f) => SHOT_PNG.test(f)).sort();
    const urls = (readOpt(folder, 'urls.txt') ?? '').split(/\r?\n/).flatMap((l) => {
      const u = SHOT_URL.exec(l);
      if (!u) return [];
      const n = Number(u[1]);
      const files = pngs
        .filter((f) => Number(SHOT_PNG.exec(f)![1]) === n)
        .map((f) => ({ path: `${name}/${f}`, width: Number(SHOT_PNG.exec(f)![2]), bytes: statSync(join(folder, f)).size }));
      return [{ n, url: u[2], files }];
    });
    return [{ name, task: m[1], round: Number(m[2]), urls }];
  });
}

export function dashboardData(root: string, opts: { pending?: boolean } = {}): Dashboard {
  const base = { schema: SCHEMA, node: process.execPath, entry: realpathSync(process.argv[1]) };
  const git = gitInfo(root);
  if (!git) return { ...base, flow: false, root: null, branch: null };
  const r = git.root;
  if (!existsSync(join(r, FLOW_DIR))) return { ...base, flow: false, root: r, branch: git.branch };

  const issues: string[] = [];
  const part = <T>(field: string, fallback: T, fn: () => T): T => {
    try { return fn(); } catch (e) {
      const why = (e as NodeJS.ErrnoException).code ?? (e instanceof Error ? e.message : String(e));
      issues.push(`dashboard: ${field} unreadable: ${why}`);
      return fallback;
    }
  };

  const stage: Stage = loadConfig(r).stage;
  const lang: Lang = detectLang();
  const flowRows = part('features', { rows: [] as FeatureRow[], tasks: [] as Task[] }, () => ({ rows: featureIndex(r), tasks: loadTasks(r) }));
  const { rows, tasks } = flowRows;
  const pending: Pending = {
    signoff: part<Draft[]>('pending.signoff', [], () => signoffDrafts(r, stage, rows, issues)),
    assumed: part<Found[]>('pending.assumed', [], () => assumedLines(r, stage, rows)),
    leftForUser: part<Found[]>('pending.leftForUser', [], () => leftForUser(r, rows)),
    manual: manualItems(tasks),
  };
  const done = (loadBrain(r) as { dashboard_done?: unknown }).dashboard_done;
  const head: Dashboard = { ...base, flow: true, root: r, branch: git.branch, stage, lang, pending, handled: Array.isArray(done) ? done as Handled[] : [] };
  if (opts.pending) return head;

  const usage = part<ComponentUse[]>('components', [], () => componentUsage(r));
  const shots = part<Shot[]>('screenshots', [], () => screenshots(r));
  const blocked = new Set(openTasks(tasks).blocked.map((b) => b.task));
  const stateOf = (t: Task) => (t.done ? 'done' : t.children.length ? 'parent' : blocked.has(t) ? 'blocked' : 'ready');
  const docs = {
    product: part<Doc | null>('docs.product', null, () => docAt(r, `${FLOW_DIR}/PRODUCT.md`)),
    architecture: part<Doc | null>('docs.architecture', null, () => docAt(r, `${FLOW_DIR}/ARCHITECTURE.md`)),
    ux: part<Doc | null>('docs.ux', null, () => docAt(r, `${FLOW_DIR}/UX.md`)),
    design: part<Doc | null>('docs.design', null, () => {
      const design = designDocPath(r);
      return design ? docAt(r, design, false) : null;
    }),
  };
  const features = part<Feature[]>('features', [], () => rows.map((row) => {
    const text = readOpt(r, conceptOf(row.slug));
    return {
      ...row,
      concept: text === undefined ? null : docFrom(conceptOf(row.slug), text),
      pages: pagesUnder(text ?? '', '頁面'),
      components: usage.filter((c) => c.usedBy.includes(row.slug) || c.plannedBy.includes(row.slug)).map((c) => c.name),
      tasks: tasks.filter((t) => t.feature === row.slug).map((t) => ({
        id: t.id, text: t.text, done: t.done, priority: t.priority ?? null, accept: t.accept ?? null, file: t.file, line: t.line, state: stateOf(t),
      })),
    };
  }));
  const pages = part<Page[]>('pages', [], () => {
    const ux = readOpt(r, `${FLOW_DIR}/UX.md`);
    if (ux === undefined) return [];
    const lines = ux.split(/\r?\n/);
    const start = lines.findIndex((l) => /^##\s*頁面地圖\s*$/.test(l));
    const onConcept = new Map(rows.map((row) => [row.slug, pagesUnder(readOpt(r, conceptOf(row.slug)) ?? '', '頁面')] as const));
    return pagesUnder(ux, '頁面地圖').map((id) => {
      const at = lines.findIndex((l, i) => i > start && l.startsWith(`- \`${id}\``));
      return { id, line: at + 1, text: lines[at], features: rows.filter((row) => onConcept.get(row.slug)?.includes(id)).map((row) => row.slug) };
    });
  });
  const taskFeature = new Map(tasks.map((t) => [t.id, t.feature]));
  const components: Component[] = usage.map((c) => ({
    name: c.name, path: c.path, story: c.story, line: c.line, usedBy: c.usedBy, plannedBy: c.plannedBy,
    shots: shots.filter((s) => {
      const f = taskFeature.get(s.task);
      return !!f && (c.usedBy.includes(f) || c.plannedBy.includes(f));
    }).map((s) => s.name),
  }));
  const flowIss = part<string[]>('issues', [], () => flowIssues(r, lang));
  return {
    ...head,
    docs, pages, components, features,
    shotsDir: shotsDir(r),
    screenshots: shots,
    issues: [...flowIss, ...issues],
  };
}
