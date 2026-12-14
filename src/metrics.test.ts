import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadBrain } from './brain.js';
import { flowMetrics, lastReleaseTag, periods, readReviews } from './metrics.js';

process.env.GIT_CONFIG_GLOBAL = join(mkdtempSync(join(tmpdir(), 'cto-gitconfig-')), 'gitconfig'); // never the user's global config
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
process.env.GIT_CONFIG_NOSYSTEM = '1';

const NOW = new Date(2026, 11, 20, 12); // local noon: the 14-day windows are calendar days
const RV = 'docs/cto_jev/features/f/REVIEW.md';
const tmp = () => mkdtempSync(join(tmpdir(), 'cto-metrics-'));
const brainWith = (turn_warnings: number[]) => ({ ...loadBrain(tmp()), turn_warnings });
const entry = (heading: string, ...lines: string[]) => `## ${heading}\n${lines.join('\n')}\n`;
const rounds = (n: number, p1: number, p23: number) =>
  '- ' + Array.from({ length: n }, (_, i) => `Round ${i + 1}: P1 ${i === 0 ? p1 : 0}, P2 ${i === 0 ? p23 : 0}, P3 0`).join('; ');

function put(root: string, f: string, text: string): void {
  mkdirSync(dirname(join(root, f)), { recursive: true });
  writeFileSync(join(root, f), text);
}

function git(root: string, args: string[], at?: string): string {
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  if (at) Object.assign(env, { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
  return execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// git init runs once; each repo copies it, since a git spawn costs ~85 ms on Windows and a copy ~20 ms
const initTemplate = (() => { const d = tmp(); git(d, ['init', '-q']); return d; })();

/** A plain folder with the files, for tests whose function under test reads files and no git. */
function dirWith(files: Record<string, string>): string {
  const root = tmp();
  for (const [f, text] of Object.entries(files)) put(root, f, text);
  return root;
}

/** A repo whose commits carry the given dates and tags; each commit may also write files. */
function repo(commits: { at: string; tag?: string; files?: Record<string, string> }[]): string {
  const root = tmp();
  cpSync(initTemplate, root, { recursive: true });
  for (const c of commits) {
    for (const [f, text] of Object.entries(c.files ?? {})) put(root, f, text);
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '--allow-empty', '-m', 'c'], c.at);
    if (c.tag) git(root, ['tag', c.tag]);
  }
  return root;
}

test('readReviews: the SPEC example counts; a dated heading with no count line, an undated one, and `Look round` or lowercase lines are not reviews', () => {
  const root = dirWith({ [RV]: '# f\n\n## 2026-12-09 · wave X\n- Round 1: P1 1, P2 2, P3 0\n- Round 2: P1 0, P2 0, P3 1\n- Look round 1: P1 2, other 3\n- round 1: P1 2\n\n## 2026-12-01 docs\nLeft for the user:\n- P3 x\n\n## wave Y\n- Round 1: P1 9, P2 9, P3 9\n' });
  assert.deepEqual(readReviews(root), [{ date: '2026-12-09', rounds: 2, p1: 1, p23: 3, left: 0 }]);
});

test('count lines: the real old and new formats, one heading each', () => {
  const sections = [
    '- Round 1 P1 2', // number after the label, no colon
    '- 第 1 輪：P1 1（說明）、P2 4、P3 7', // Chinese marker, notes after the number
    '- Round 1: 0 P1, 3 P2, 3 P3.', // number before the label
    '- 第 1 輪 P1: 9、P2: 約 15；第 2 輪 P1: 4、P2: 11', // two rounds on one line, 約 before a number
    '- 第 3 輪：P1，未修', // a label with no number is 0
  ];
  const root = dirWith({ [RV]: sections.map((l, i) => entry(`2026-12-10 · ${'abcde'[i]}`, l)).join('') });
  assert.deepEqual(readReviews(root)!.map((r) => [r.rounds, r.p1, r.p23]), [[1, 2, 0], [1, 1, 11], [1, 0, 6], [2, 13, 26], [1, 0, 0]]);
});

test('Left for the user: `- P1/P2/P3` items after the label until a column-0 line that is not a bullet; blank lines do not end it', () => {
  const root = dirWith({ [RV]: entry('2026-12-10 · left', '- Round 1: P1 0, P2 0, P3 0', 'Left for the user (prototype):', '  - P3 a', '  - P3 b', '  - note, not an item', 'Done in prototype.', '- P2 after a plain line') + entry('2026-12-10 · left2', '- Round 1: P1 0, P2 0, P3 0', '- Left for the user:', '', '  - P2 y', '  - P1 x') });
  assert.deepEqual(readReviews(root)!.map((r) => r.left), [2, 2]);
});

test('the same heading in two features is one review: rounds take the most, the other counts add up', () => {
  const root = dirWith({
    'docs/cto_jev/features/a/REVIEW.md': entry('2026-12-04 release（PR x）', '- Round 1: P1 0, P2 1, P3 0') + entry('2026-12-05 · y', '- Round 1: P1 0, P2 0, P3 0', '- Round 2: P1 0, P2 0, P3 0'),
    'docs/cto_jev/features/b/REVIEW.md': entry('2026-12-04 release（PR x）', '- Round 1: P1 0, P2 1, P3 0') + entry('2026-12-05 · y', '- Round 1: P1 1, P2 0, P3 0'),
  });
  assert.deepEqual(readReviews(root), [
    { date: '2026-12-04', rounds: 1, p1: 0, p23: 2, left: 0 },
    { date: '2026-12-05', rounds: 2, p1: 1, p23: 0, left: 0 },
  ]);
});

test('unreadable REVIEW.md (a folder in its place) fails the whole read; a feature without one is skipped; no features folder is no reviews', () => {
  const root = repo([{ at: '2026-12-08T12:00:00 +0000', files: {
    'docs/cto_jev/features/a/SPEC.md': 'x',
    'docs/cto_jev/features/b/REVIEW.md': entry('2026-12-01 · b', '- Round 1: P1 0, P2 0, P3 0'),
  } }]);
  assert.equal(readReviews(root)!.length, 1);
  assert.deepEqual(readReviews(tmp()), []);
  mkdirSync(join(root, 'docs/cto_jev/features/c/REVIEW.md'), { recursive: true });
  assert.equal(readReviews(root), undefined);
  assert.equal(flowMetrics(root, brainWith([]), NOW), undefined);
});

test('git failure: outside a repo, or in a repo with no commit, periods and the flow are undefined', () => {
  const plain = tmp();
  put(plain, RV, entry('2026-12-01 · a', '- Round 1: P1 0, P2 0, P3 0'));
  assert.equal(periods(plain, NOW), undefined);
  assert.equal(flowMetrics(plain, brainWith([]), NOW), undefined);
  assert.equal(periods(repo([]), NOW), undefined);
});

test('periods with tags: the last v* tag is this release, the one before it the previous; a review dated on the older tag is in the previous one', () => {
  const root = repo([
    { at: '2026-12-01T12:00:00 +0000', tag: 'v1.0.0' },
    { at: '2026-12-15T12:00:00 +0000', tag: 'v1.1.0' },
    { at: '2026-12-20T12:00:00 +0000', tag: 'deploy-x', files: { [RV]: entry('2026-12-01 · a', '- Round 1: P1 0, P2 0, P3 0') + entry('2026-12-15 · b', '- Round 1: P1 0, P2 0, P3 0') + entry('2026-12-16 · c', '- Round 1: P1 0, P2 0, P3 0') + entry('2026-12-19 · d', '- Round 1: P1 1, P2 0, P3 0') + entry('2026-11-30 · e', '- Round 1: P1 0, P2 0, P3 0') } },
  ]);
  const p = periods(root, NOW)!;
  assert.equal(p.tag, 'v1.1.0');
  assert.equal(p.prevTag, 'v1.0.0');
  assert.equal(p.current.lo, '2026-12-15');
  assert.equal(p.previous.lo, '2026-12-01');
  assert.equal(p.previous.hi, '2026-12-15');
  assert.equal(lastReleaseTag(root), 'v1.1.0', 'deploy-… is not a release tag');
  const m = flowMetrics(root, brainWith([]), NOW)!;
  assert.equal(m.current.reviews, 2); // 12-16, 12-19
  assert.equal(m.previous.reviews, 1); // 12-15 only: 12-01 is the older tag's day, 11-30 is before both
  assert.equal(m.comparable, false);
});

test('one tag: the previous period is everything up to it, and a review dated the tag day counts there', () => {
  const root = repo([{ at: '2026-12-08T12:00:00 +0000', tag: 'v1.0.0', files: { [RV]: entry('2026-11-01 · a', '- Round 1: P1 0, P2 0, P3 0') + entry('2026-12-08 · b', '- Round 1: P1 0, P2 0, P3 0') + entry('2026-12-09 · c', '- Round 1: P1 0, P2 0, P3 0') } }]);
  const p = periods(root, NOW)!;
  assert.equal(p.tag, 'v1.0.0');
  assert.equal(p.prevTag, undefined);
  assert.equal(p.previous.lo, undefined);
  assert.equal(p.previous.hi, '2026-12-08');
  const m = flowMetrics(root, brainWith([]), NOW)!;
  assert.equal(m.previous.reviews, 2);
  assert.equal(m.current.reviews, 1);
});

test('no tags: the last 14 days against the 14 before, by calendar day', () => {
  const root = repo([{ at: '2026-12-01T12:00:00 +0000', files: { [RV]: entry('2026-12-10 · a', rounds(1, 0, 0)) + entry('2026-12-07 · b', rounds(1, 0, 0)) + entry('2026-12-06 · c', rounds(1, 0, 0)) + entry('2026-11-30 · d', rounds(1, 0, 0)) } }]);
  const p = periods(root, NOW)!;
  assert.equal(p.tag, undefined);
  assert.equal(p.current.lo, '2026-12-06'); // 12-07 .. 12-20
  assert.equal(p.previous.hi, '2026-12-06');
  assert.equal(lastReleaseTag(root), undefined);
  const m = flowMetrics(root, brainWith([]), NOW)!;
  assert.equal(m.current.reviews, 2);
  assert.equal(m.previous.reviews, 2);
});

/** Reviews before, then after, in the no-tag windows (after wraps over the 14 days); each row is [rounds, P1, P2+P3]. */
function flowFor(prev: [number, number, number][], cur: [number, number, number][]) {
  const rows = [
    ...prev.map((r, i) => [`2026-12-0${i + 1}`, r] as const),
    ...cur.map((r, i) => [`2026-12-${String(7 + (i % 14)).padStart(2, '0')}`, r] as const),
  ];
  const text = rows.map(([d, [n, p1, p23]], i) => entry(`${d} · ${i}`, rounds(n, p1, p23))).join('');
  const root = repo([{ at: '2026-12-01T12:00:00 +0000', files: { [RV]: text } }]);
  return flowMetrics(root, brainWith([]), NOW)!;
}

test('averages and worse: a rise of 1.5x or more on the raw average is worse; a P1 rise from zero is worse; rounds from a rise of 3.0 from 2.0', () => {
  // Before: rounds 2.0, P1 0.0, P2+P3 2.0. After: rounds 2.9 (not worse), P1 0.5, P2+P3 3.0 (exactly 1.5x).
  const m = flowFor([[2, 0, 2], [2, 0, 2], [2, 0, 2], [2, 0, 2]], [...Array(9).fill([3, 0, 3]), [2, 5, 3]] as [number, number, number][]);
  assert.equal(m.current.avg.rounds, 2.9);
  assert.equal(m.previous.avg.p23, 2);
  assert.equal(m.comparable, true);
  assert.deepEqual(m.worse, { rounds: false, p1: true, p23: true, left: false, longTurns: false });

  const up = flowFor([[2, 0, 2], [2, 0, 2], [2, 0, 2], [2, 0, 2]], Array(10).fill([3, 0, 0]));
  assert.deepEqual(up.worse, { rounds: true, p1: false, p23: false, left: false, longTurns: false }, '3.0 rounds vs 2.0 is worse; P2+P3 0 is not');
});

test('unrounded: P2+P3 2.0 before and 2.96 after is not worse, though it prints 3.0', () => {
  const m = flowFor([[2, 0, 2], [2, 0, 2], [2, 0, 2], [2, 0, 2]], [...Array(24).fill([2, 0, 3]), [2, 0, 2]] as [number, number, number][]);
  assert.equal(m.current.reviews, 25);
  assert.equal(m.current.avg.p23, 2.96);
  assert.equal(m.previous.avg.p23, 2);
  assert.equal(m.worse.p23, false, '2.96 is below 1.5 x 2.0 = 3.0 when compared raw');
});

test('exactly 3 earlier reviews is comparable: the same rise is worse, the same level is not', () => {
  const m = flowFor([[2, 0, 2], [2, 0, 2], [2, 0, 2]], Array(10).fill([3, 0, 3]));
  assert.equal(m.previous.reviews, 3);
  assert.equal(m.comparable, true);
  assert.deepEqual(m.worse, { rounds: true, p1: false, p23: true, left: false, longTurns: false });

  const same = flowFor([[2, 0, 2], [2, 0, 2], [2, 0, 2]], Array(10).fill([2, 0, 2]));
  assert.equal(same.comparable, true);
  assert.deepEqual(Object.values(same.worse), [false, false, false, false, false]);
});

test('from zero: P2+P3 going above zero is worse, rounds from zero is not', () => {
  const m = flowFor(Array(4).fill([1, 0, 0]), Array(10).fill([1, 0, 1]));
  assert.equal(m.previous.avg.p23, 0);
  assert.deepEqual(m.worse, { rounds: false, p1: false, p23: true, left: false, longTurns: false });
});

test('fewer than three reviews before: nothing is compared, the averages still show', () => {
  const m = flowFor([[1, 0, 0], [1, 0, 0]], Array(10).fill([9, 9, 9]));
  assert.equal(m.previous.reviews, 2);
  assert.equal(m.current.reviews, 10);
  assert.equal(m.comparable, false);
  assert.deepEqual(Object.values(m.worse), [false, false, false, false, false]);
  assert.equal(m.current.avg.rounds, 9);
});

test('long turns: compared only when the oldest kept warning is not after the previous period start; otherwise n/a', () => {
  const at = (day: string) => Date.parse(`${day}T12:00:00Z`);
  const rv = entry('2026-12-05 · a', rounds(1, 0, 0)) + entry('2026-12-06 · b', rounds(1, 0, 0)) + entry('2026-12-07 · c', rounds(1, 0, 0)) + entry('2026-12-08 · d', rounds(1, 0, 0))
    + entry('2026-12-16 · e', rounds(1, 0, 0)) + entry('2026-12-17 · f', rounds(1, 0, 0)) + entry('2026-12-18 · g', rounds(1, 0, 0)) + entry('2026-12-19 · h', rounds(1, 0, 0));
  const root = repo([
    { at: '2026-12-01T12:00:00 +0000', tag: 'v1.0.0' },
    { at: '2026-12-15T12:00:00 +0000', tag: 'v1.1.0', files: { [RV]: rv } },
  ]);
  const before = at('2026-11-20'); // before v1.0.0: the record reaches back past the previous period's start
  const prevWarn = at('2026-12-05'); // in (v1.0.0, v1.1.0]
  const thisWarn = at('2026-12-17'); // after v1.1.0

  const covered = flowMetrics(root, brainWith([before, prevWarn, thisWarn]), NOW)!;
  assert.equal(covered.previous.avg.longTurns, 0.25);
  assert.equal(covered.current.avg.longTurns, 0.25);
  assert.equal(covered.worse.longTurns, false);

  const cut = flowMetrics(root, brainWith([prevWarn, thisWarn]), NOW)!; // oldest kept is after the previous start
  assert.equal(cut.previous.avg.longTurns, undefined);
  assert.equal(cut.current.avg.longTurns, 0.25);
  assert.equal(flowMetrics(root, brainWith([]), NOW)!.previous.avg.longTurns, undefined);

  const junk = { ...loadBrain(tmp()), turn_warnings: 5 as unknown as number[] }; // a damaged brain counts as no warnings
  assert.equal(flowMetrics(root, junk, NOW)!.current.avg.longTurns, 0);
});
