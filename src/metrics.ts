import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitPath, type Brain } from './brain.js';
import { FLOW_DIR } from './flow.js';

// Flow metrics: per-review averages from docs/cto_jev/features/*/REVIEW.md, for this release and the one before it.
// Shows only, never blocks. Rules: docs/cto_jev/features/flow-metrics/SPEC.md.

export type Key = 'rounds' | 'p1' | 'p23' | 'left' | 'longTurns';
export const METRIC_KEYS: Key[] = ['rounds', 'p1', 'p23', 'left', 'longTurns'];
export const METRIC_NAMES: Record<Key, string> = {
  rounds: 'rounds/review', p1: 'P1/review', p23: 'P2+P3/review', left: 'left/review', longTurns: 'long turns/review',
};

export interface Review { date: string; rounds: number; p1: number; p23: number; left: number }
/** lo is exclusive, hi inclusive; undefined is open. Dates are YYYY-MM-DD, times are ms. */
export interface Window { lo?: string; hi?: string; loMs?: number; hiMs?: number }
export interface Periods { tag?: string; prevTag?: string; current: Window; previous: Window }
export interface Side { reviews: number; turns: number; avg: Record<Key, number | undefined> }
export interface FlowMetrics { tag?: string; prevTag?: string; current: Side; previous: Side; comparable: boolean; worse: Record<Key, boolean> }

const DAY = 86_400_000;
const MIN_COMPARABLE = 3;

const git = (root: string, args: string[]): string =>
  execFileSync(gitPath(), args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

// undefined when no v* tag is reachable from rev. A repo where git itself fails throws in periods() first.
const describeTag = (root: string, rev: string[] = []): string | undefined => {
  try { return git(root, ['describe', '--tags', '--abbrev=0', '--match', 'v*', ...rev]) || undefined; } catch { return undefined; }
};

/** The latest release tag, `git describe --tags --abbrev=0 --match "v*"`. Shared with `cto tests`. */
export const lastReleaseTag = (root: string): string | undefined => describeTag(root);

const commitOf = (root: string, rev: string) => ({
  date: git(root, ['log', '-1', '--format=%cs', rev]),
  ms: Number(git(root, ['log', '-1', '--format=%ct', rev])) * 1000,
});

const pad = (n: number) => String(n).padStart(2, '0');

/** No tag: the last 14 days against the 14 before. Turn windows use 14×24h back from now. */
function fourteenDays(now: Date): Periods {
  const day = (n: number) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - n);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const ms = (n: number) => now.getTime() - n * DAY;
  return {
    current: { lo: day(14), hi: day(0), loMs: ms(14) },
    previous: { lo: day(28), hi: day(14), loMs: ms(28), hiMs: ms(14) },
  };
}

/** The two windows. undefined when git fails (not a repo, no commits, a commit that cannot be read). */
export function periods(root: string, now: Date): Periods | undefined {
  try {
    git(root, ['rev-parse', '--verify', '-q', 'HEAD']); // throws outside a repo or before the first commit
    const tag = describeTag(root);
    if (!tag) return fourteenDays(now);
    const t0 = commitOf(root, tag);
    const prevTag = describeTag(root, [`${tag}^`]);
    if (!prevTag) return { tag, current: { lo: t0.date, loMs: t0.ms }, previous: { hi: t0.date, hiMs: t0.ms } };
    const t1 = commitOf(root, prevTag);
    return {
      tag, prevTag,
      current: { lo: t0.date, loMs: t0.ms },
      previous: { lo: t1.date, hi: t0.date, loMs: t1.ms, hiMs: t0.ms },
    };
  } catch {
    return undefined;
  }
}

// Count lines: `- ` straight before `Round <n>` or `第 <n> 輪`. Each marker starts a round; its numbers come after it.
const COUNT_LINE = /^\s*- (?:Round \d+|第\s*\d+\s*輪)/;
const MARK = /Round \d+|第\s*\d+\s*輪/g;
const HEADING = /^##\s+(.*)$/;
const DATE = /\d{4}-\d{2}-\d{2}/;
export const LEFT_START = /^\s*(?:-\s+)?(?:\(prototype\)\s*)?Left for the user/;
export const LEFT_ITEM = /^\s*- P[123]\b/;

/** P1/P2/P3 in one round's text: the number after the label wins; otherwise the number before it; else 0. */
function countOf(seg: string, key: string): number {
  const after = new RegExp(`${key}[\\s:：]*(?:約\\s*)?(\\d+)`).exec(seg);
  if (after) return Number(after[1]);
  const before = new RegExp(`(\\d+)\\s*${key}(?!\\d)`).exec(seg);
  return before ? Number(before[1]) : 0;
}

function countLine(line: string): { rounds: number; p1: number; p23: number } {
  const marks = [...line.matchAll(MARK)];
  let p1 = 0;
  let p23 = 0;
  marks.forEach((m, i) => {
    const start = (m.index ?? 0) + m[0].length;
    const seg = line.slice(start, marks[i + 1]?.index ?? line.length);
    p1 += countOf(seg, 'P1');
    p23 += countOf(seg, 'P2') + countOf(seg, 'P3');
  });
  return { rounds: marks.length, p1, p23 };
}

/** Every `## ` section in file order; start is the 1-based line of its heading. Text before the first heading belongs to none. */
export function reviewSections(text: string): { heading: string; start: number; lines: string[] }[] {
  const sections: { heading: string; start: number; lines: string[] }[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const h = HEADING.exec(line);
    if (h) sections.push({ heading: h[1].trim(), start: i + 1, lines: [] });
    else sections.at(-1)?.lines.push(line);
  });
  return sections;
}

/** Dated `## ` sections with at least one count line, in file order: the reviews parseReviews counts. */
export function reviewEntries(text: string): { heading: string; start: number; lines: string[] }[] {
  return reviewSections(text).filter((s) => DATE.test(s.heading) && s.lines.some((l) => COUNT_LINE.test(l)));
}

function parseReviews(text: string): { heading: string; review: Review }[] {
  const out: { heading: string; review: Review }[] = [];
  for (const { heading, lines } of reviewEntries(text)) {
    const date = DATE.exec(heading)?.[0] ?? '';
    let rounds = 0;
    let p1 = 0;
    let p23 = 0;
    for (const l of lines.filter((l) => COUNT_LINE.test(l))) {
      const c = countLine(l);
      rounds += c.rounds;
      p1 += c.p1;
      p23 += c.p23;
    }
    // Left for the user: `- P1/P2/P3` items after the label, until a column-0 line that is not a bullet. Blank lines do not end it.
    let left = 0;
    let inLeft = false;
    for (const l of lines) {
      if (LEFT_START.test(l)) { inLeft = true; continue; }
      if (!inLeft || l.trim() === '') continue;
      if (!/^\s/.test(l) && !/^-\s/.test(l)) { inLeft = false; continue; }
      if (LEFT_ITEM.test(l)) left++;
    }
    out.push({ heading, review: { date, rounds, p1, p23, left } });
  }
  return out;
}

/**
 * Every review in docs/cto_jev/features/*\/REVIEW.md. A heading text seen in several files is one review (a release
 * review written per feature): rounds take the largest count, the other counts add up. undefined when a REVIEW.md
 * exists but cannot be read.
 */
export function readReviews(root: string): Review[] | undefined {
  const dir = join(root, FLOW_DIR, 'features');
  let slugs: string[];
  try { slugs = readdirSync(dir); } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : undefined; }
  const byHeading = new Map<string, Review>();
  for (const slug of slugs.sort()) {
    const file = join(dir, slug, 'REVIEW.md');
    if (!existsSync(file)) continue;
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch { return undefined; }
    for (const { heading, review } of parseReviews(text)) {
      const seen = byHeading.get(heading);
      if (!seen) byHeading.set(heading, review);
      else {
        seen.rounds = Math.max(seen.rounds, review.rounds);
        seen.p1 += review.p1;
        seen.p23 += review.p23;
        seen.left += review.left;
      }
    }
  }
  return [...byHeading.values()];
}

const inDates = (d: string, w: Window) => (w.lo === undefined || d > w.lo) && (w.hi === undefined || d <= w.hi);
const inTimes = (t: number, w: Window) => (w.loMs === undefined || t > w.loMs) && (w.hiMs === undefined || t <= w.hiMs);

/** undefined when git or a REVIEW.md cannot be read: the caller then shows no flow metrics at all. */
export function flowMetrics(root: string, brain: Brain, now: Date): FlowMetrics | undefined {
  const p = periods(root, now);
  const reviews = readReviews(root);
  if (!p || !reviews) return undefined;
  const warnings = (Array.isArray(brain.turn_warnings) ? brain.turn_warnings : []).filter((t) => typeof t === 'number');
  const oldest = warnings.length ? Math.min(...warnings) : undefined;
  // The previous period's turn record is complete only if the oldest kept warning is not after its start.
  const previousCovered = oldest !== undefined && oldest <= (p.previous.loMs ?? -Infinity);

  const side = (w: Window): Side => {
    const rs = reviews.filter((r) => inDates(r.date, w));
    const n = rs.length;
    const sum = (f: (r: Review) => number) => rs.reduce((a, r) => a + f(r), 0);
    const avg = (total: number) => (n ? total / n : undefined);
    const turns = warnings.filter((t) => inTimes(t, w)).length;
    return {
      reviews: n,
      turns,
      avg: {
        rounds: avg(sum((r) => r.rounds)),
        p1: avg(sum((r) => r.p1)),
        p23: avg(sum((r) => r.p23)),
        left: avg(sum((r) => r.left)),
        longTurns: avg(turns),
      },
    };
  };
  const current = side(p.current);
  const previous = side(p.previous);
  if (!previousCovered) previous.avg.longTurns = undefined;

  const comparable = previous.reviews >= MIN_COMPARABLE;
  const isWorse = (k: Key): boolean => {
    const cur = current.avg[k];
    const prev = previous.avg[k];
    if (!comparable || cur === undefined || prev === undefined) return false;
    // From zero, any rise counts except rounds (a rise from no rounds is not a regression).
    if (prev === 0) return k !== 'rounds' && cur > 0;
    return cur >= prev * 1.5;
  };
  const worse = Object.fromEntries(METRIC_KEYS.map((k) => [k, isWorse(k)])) as Record<Key, boolean>;
  return { tag: p.tag, prevTag: p.prevTag, current, previous, comparable, worse };
}
