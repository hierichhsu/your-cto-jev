import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { baselineMap, gitPath, loadBrain, loadConfig, saveBrain, withBrainLock } from './brain.js';
import { flowIssues, pagesUnder } from './brief.js';
import { componentUsage, designDocPath, type ComponentUse } from './components.js';
import { docStatus, featureIndex, FLOW_DIR, loadTasks, openTasks, type FeatureRow, type Task } from './flow.js';
import { signDocs, signedCopy, signedDir } from './hooks.js';
import { detectLang, type Lang } from './i18n.js';
import { LEFT_ITEM, LEFT_START, reviewEntries, reviewSections } from './metrics.js';
import { docHash, docName, protectedText, signoffDoc, signoffDocPaths } from './signoff.js';
import { isManualAccept, lookText } from './turn.js';

// `cto dashboard --json` data: what the Orca plugin and the cto view show. `dashboardData` is read-only (only sign and done write), Jev is not
// called, INDEX.md is not refreshed. A part that cannot be read goes empty and is named in `issues`; the rest still prints.

const SCHEMA = 1;
const DOC_CHARS = 20_000;
const SHOT_DIR = /^(.+)-(\d+)$/;
const SHOT_URL = /^(\d+)\s+(\S+)/;
const SHOT_PNG = /^(\d+)-(\d+)\.png$/;

type Stage = 'prototype' | 'build';
export interface Section { heading: string; line: number; text: string; quote: string | null }
export interface Doc { path: string; status: string | null; sections: Section[] }
export interface Change { heading: string; change: 'added' | 'changed' | 'removed'; added: string[]; removed: string[] }
export interface Summary { previous: boolean; changes: Change[]; headings: string[]; assumed: string[] }
export interface Draft { path: string; name: string; status: string; hash: string; text: string; summary: Summary }
export interface Found { file: string; line: number; text: string }
export interface Manual { id: string; feature: string; file: string; line: number; what: string; where: string | null; task: string }
export interface Pending { signoff: Draft[]; assumed: Found[]; leftForUser: Found[]; manual: Manual[] }
export interface Handled { id: string; where: string; at: string }
export interface Shot { name: string; task: string; round: number; urls: { n: number; url: string; files: { path: string; width: number; bytes: number }[] }[] }
export interface Page { id: string; line: number; text: string; features: string[] }
// `quote` is the raw DESIGN.md entry line: the worker finds it again when the entry has moved.
export interface Component { name: string; path: string; story: string | null; line: number; quote: string | null; usedBy: string[]; plannedBy: string[]; shots: string[] }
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
  const git = (...args: string[]) => execFileSync(gitPath(), args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try { return { root: git('rev-parse', '--show-toplevel'), branch: git('branch', '--show-current') || null }; }
  catch { return undefined; }
}

/** The git toplevel as dashboardData resolves it, so a cwd in a subfolder names the same repo; the cwd itself outside git. */
const toplevelOf = (cwd: string) => gitInfo(cwd)?.root ?? cwd;

/** undefined when the file is absent. Any other read error propagates, so the part that reads it can name the field. */
function readOpt(root: string, rel: string): string | undefined {
  try { return readFileSync(join(root, rel), 'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
}

const clip = (s: string) => (s.length > DOC_CHARS ? `${s.slice(0, DOC_CHARS)}…` : s);
const docFrom = (path: string, text: string, status = true): Doc => ({
  path,
  status: status ? docStatus(text) : null,
  // `quote` is the first non-blank line as written: `text` is trimmed, so an indented first line would not match the file.
  sections: reviewSections(text).map((s) => ({ heading: s.heading, line: s.start, text: clip(s.lines.join('\n').trim()), quote: s.lines.find((l) => l.trim() !== '') ?? null })),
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
  let dir: string | undefined | null = null; // one git call per read, and none when nothing is a draft
  return paths.flatMap((path): Draft[] => {
    const text = readOpt(root, path);
    if (text === undefined) return [];
    const status = docStatus(text);
    if (status === 'missing') issues.push(`${path}: no Status line`);
    if (status !== 'draft') return [];
    if (dir === null) dir = signedDir(root);
    const copy = dir === undefined ? undefined : signedCopy(dir, path);
    let before: string | undefined;
    try { before = copy === undefined ? undefined : readFileSync(copy, 'utf8'); } catch { /* never signed here */ }
    // Hashed from the text just read: an edit between two reads would pair the old text with a new hash, and Approve would sign unseen text.
    return [{ path, name: docName(path), status, hash: createHash('sha256').update(protectedText(text)).digest('hex'), text, summary: signoffSummary(before, text) }];
  });
}

/** `## ` sections of a doc, each its trimmed non-blank lines; what comes before the first one (title, Status line) is left out. */
function sectionsOf(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let cur: string[] | undefined;
  for (const line of text.split(/\r?\n/)) {
    const h = /^##\s+(.*?)\s*$/.exec(line);
    if (h) out.set(h[1], (cur = out.get(h[1]) ?? []));
    else if (cur && line.trim()) cur.push(line.trim());
  }
  return out;
}

/** Lines of `a` left after taking out one copy of each line of `b`: a repeated line counts as many times as it appears. */
function minus(a: string[], b: string[]): string[] {
  const left = [...b];
  return a.filter((l) => { const i = left.indexOf(l); if (i < 0) return true; left.splice(i, 1); return false; });
}

/** What the sign-off card shows before the full text: the sections changed since the signed copy, and the Assumed lines. */
export function signoffSummary(before: string | undefined, text: string): Summary {
  const now = sectionsOf(text);
  const assumed = text.split(/\r?\n/).filter((l) => /^\s*(?:-\s+)?Assumed:/.test(l));
  const headings = [...now.keys()];
  if (before === undefined) return { previous: false, changes: [], headings, assumed };
  const old = sectionsOf(before);
  const changes: Change[] = [];
  for (const [heading, lines] of now) {
    const was = old.get(heading);
    if (was === undefined) changes.push({ heading, change: 'added', added: lines, removed: [] });
    else {
      const added = minus(lines, was);
      const removed = minus(was, lines);
      if (added.length || removed.length) changes.push({ heading, change: 'changed', added, removed });
    }
  }
  for (const [heading, lines] of old) if (!now.has(heading)) changes.push({ heading, change: 'removed', added: [], removed: lines });
  return { previous: true, changes, headings, assumed };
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
function leftForUser(root: string, rows: FeatureRow[], tasks: Task[]): Found[] {
  return rows.flatMap((row) => {
    const file = `${FLOW_DIR}/features/${row.slug}/REVIEW.md`;
    const ids = new Set(tasks.filter((t) => t.feature === row.slug).map((t) => t.id));
    // An item already filed as a task of this feature (`→ X-7`) is no longer the user's to decide.
    const filed = (l: string) => [...l.matchAll(/→\s*([A-Za-z][\w-]*-\d+(?:\.\d+)*)/g)].some((m) => ids.has(m[1]));
    const last = reviewEntries(readOpt(root, file) ?? '').at(-1);
    if (!last) return [];
    let inLeft = false;
    return last.lines.flatMap((l, i) => {
      if (LEFT_START.test(l)) { inLeft = true; return []; }
      if (!inLeft || l.trim() === '') return [];
      // A column-0 line that is not a bullet ends the list; blank lines do not.
      if (!/^\s/.test(l) && !/^-\s/.test(l)) { inLeft = false; return []; }
      return LEFT_ITEM.test(l) && !filed(l) ? [{ file, line: last.start + 1 + i, text: l }] : [];
    });
  });
}

/** Unchecked tasks whose acceptance is manual. ` @ ` splits what to look at from where; the last one wins. `task` is the raw task line. */
function manualItems(root: string, tasks: Task[]): Manual[] {
  const files = new Map<string, string[]>();
  const rawLine = (file: string, line: number) => {
    if (!files.has(file)) files.set(file, (readFile(root, file) ?? '').split(/\r?\n/));
    return files.get(file)![line - 1] ?? '';
  };
  return tasks.filter((t) => !t.done && isManualAccept(t.accept)).map((t) => {
    const s = lookText(t);
    const at = s.lastIndexOf(' @ ');
    return {
      id: t.id, feature: t.feature, file: t.file, line: t.line, what: at < 0 ? s : s.slice(0, at), where: at < 0 ? null : s.slice(at + 3).trim(),
      task: rawLine(t.file, t.line),
    };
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
    leftForUser: part<Found[]>('pending.leftForUser', [], () => leftForUser(r, rows, tasks)),
    manual: manualItems(r, tasks),
  };
  const done = loadBrain(r).dashboard_done;
  const head: Dashboard = { ...base, flow: true, root: r, branch: git.branch, stage, lang, pending, handled: Array.isArray(done) ? done.filter(isHandled) : [] };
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
  const designPath = designDocPath(r);
  const designLines = (designPath === undefined ? '' : readFile(r, designPath) ?? '').split(/\r?\n/);
  const components: Component[] = usage.map((c) => ({
    name: c.name, path: c.path, story: c.story, line: c.line, quote: designLines[c.line - 1] ?? null, usedBy: c.usedBy, plannedBy: c.plannedBy,
    shots: shots.filter((s) => {
      const f = taskFeature.get(s.task);
      return !!f && (c.usedBy.includes(f) || c.plannedBy.includes(f));
    }).map((s) => s.name),
  }));
  const flowIss = part<string[]>('issues', [], () => flowIssues(r, lang, usage));
  return {
    ...head,
    docs, pages, components, features,
    shotsDir: shotsDir(r),
    screenshots: shots,
    issues: [...flowIss, ...issues],
  };
}

export interface Result { code: 0 | 1 | 2 | 3 | 4; message: string }

/** Env vars that mark a coding agent's shell. Hand-kept: src/agents.ts names the agents but not their env vars. Set (even empty) in one, `dashboard sign` refuses. */
export const AGENT_MARKERS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'GEMINI_CLI', 'CURSOR_AGENT'] as const;
const HASH = /^[0-9a-f]{64}$/;
const DONE_ID = /^c[0-9a-z]{8}$/;
const DONE_WHERE = /^[^\s:]+\.md:\d+$/;
const DONE_KEPT = 200;

/** A `dashboard_done` entry as dashboardDone writes it: `{ id, where, at }`, all strings. Any other entry in the brain file is dropped. */
const isHandled = (h: unknown): h is Handled => typeof h === 'object' && h !== null && ['id', 'where', 'at'].every((k) => typeof (h as Record<string, unknown>)[k] === 'string');

/** undefined when the file is absent or is not a plain file. */
const readFile = (root: string, rel: string) => { try { return readOpt(root, rel); } catch { return undefined; } };
const inRepo = (root: string, file: string) => {
  const abs = resolve(root, file);
  return abs.startsWith(resolve(root) + sep) && existsSync(abs) && statSync(abs).isFile();
};

/**
 * The user's Approve, through the plugin: `hash` must be the doc's current docHash, so the version the user read is the
 * one signed. The hash goes into every session's baseline before the doc flips, so the stop check keeps it; a failed
 * sign puts the baseline back.
 */
export function dashboardSign(cwd: string, path: string, hash: string, env: NodeJS.ProcessEnv = process.env, sign: (root: string, lang: Lang, files: string[]) => { signed: string[] } = signDocs): Result {
  // A key that is set but empty (`CLAUDECODE= cto …`) still marks the shell: the check is on the key, not its value.
  if (AGENT_MARKERS.some((k) => env[k] !== undefined)) return { code: 4, message: `refused: this shell is an agent's (${AGENT_MARKERS.join(', ')}); only the user's Approve signs` };
  if (!HASH.test(hash)) return { code: 3, message: 'hash must be 64 lowercase hex characters' };
  const root = toplevelOf(cwd);
  const given = signoffDoc(root, root, path);
  // The real spelling: the stop check looks the baseline up by it, so a case-insensitive match must not key the baseline.
  const doc = given === undefined ? undefined : signoffDocPaths(root).find((p) => p.toLowerCase() === given.toLowerCase());
  const text = doc === undefined ? undefined : readFile(root, doc);
  if (doc === undefined || text === undefined || docStatus(text) !== 'draft') return { code: 3, message: `${path} is not a draft sign-off doc` };
  if (doc === `${FLOW_DIR}/UX.md` && loadConfig(root).stage === 'prototype') return { code: 3, message: 'UX.md is not signed in prototype' };
  if (docHash(root, doc) !== hash) return { code: 2, message: `${doc} changed since the hash was read; reread it` };

  // One lock for the whole sign: a turn's baseline (recordBaseline) cannot be taken between the write and the flip.
  return withBrainLock(root, () => {
    // The lock can wait up to 2 s: an edit in that window must not be signed, so the hash is checked again before the baseline write.
    if (docHash(root, doc) !== hash) return { code: 2, message: `${doc} changed since the hash was read; reread it` };
    const brain = loadBrain(root);
    const before = brain.signoff_baseline;
    const next = Object.fromEntries(Object.entries(before ?? {}).map(([sid, raw]) => [sid, { ...baselineMap(raw), [doc]: hash }]));
    saveBrain(root, { ...brain, signoff_baseline: next });
    const recorded = Object.values(loadBrain(root).signoff_baseline ?? {}).every((raw) => baselineMap(raw)[doc] === hash);
    if (recorded && sign(root, detectLang(), [doc]).signed.length === 1) return { code: 0, message: `signed ${doc}` };
    saveBrain(root, { ...loadBrain(root), signoff_baseline: before });
    return { code: 1, message: `could not sign ${doc}; the baseline is back as it was` };
  });
}

/** Records that the agent wrote the answer for plugin item `id` at `where`. The doc is not read or changed beyond its existence. */
export function dashboardDone(cwd: string, id: string, where: string): Result {
  const root = toplevelOf(cwd);
  const file = DONE_WHERE.test(where) ? where.slice(0, where.lastIndexOf(':')) : '';
  if (!DONE_ID.test(id) || !file || !inRepo(root, file)) return { code: 1, message: `bad id or where: ${id} ${where}` };
  // saveBrain reports a failed write only on stderr, so the entry is looked for on disk before answering ok.
  const recorded = withBrainLock(root, () => {
    const brain = loadBrain(root);
    const list = Array.isArray(brain.dashboard_done) ? brain.dashboard_done : [];
    const at = new Date().toISOString();
    saveBrain(root, { ...brain, dashboard_done: [...list, { id, where, at }].slice(-DONE_KEPT) });
    const kept = loadBrain(root).dashboard_done;
    return Array.isArray(kept) && kept.some((h) => h?.id === id && h?.at === at);
  });
  return recorded ? { code: 0, message: 'ok' } : { code: 1, message: `could not record ${id} ${where}; see the stderr line above` };
}
