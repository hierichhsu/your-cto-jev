import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { evaluate, type EvalCtx } from './api.js';
import { gitPath, loadBrain, loadConfig, saveKeeping, type CtoConfig } from './brain.js';
import { detectTestCommand } from './brief.js';
import { estimateTokens } from './diff.js';
import { FLOW_DIR, loadTasks } from './flow.js';
import { t as tr, type Lang } from './i18n.js';
import { flowMetrics, lastReleaseTag, METRIC_KEYS, METRIC_NAMES, type FlowMetrics } from './metrics.js';
import { maskSensitiveState } from './masker.js';
import type { JevQuestion } from './types.js';
import { isDropped, isManualAccept } from './turn.js';

// `cto tests`: Jev screens test files for the release's test audit. It only flags files; an agent reads the flagged
// ones and the user decides what goes (cto's test_tampering blocks an agent deleting tests on its own).
// shortcut: thresholds are uncalibrated guesses; set them from the first audits' agent verdicts.
const UNTRACED_MIN = 0.6;
const REPEATS_MIN = 0.6;
const PART_TOKENS = 7000; // a test file; two of them for a pair
const SPEC_TOKENS = 12000; // with a test file, inside Jev's 24k chunk
export const TEST_FILE = /\.(test|spec|cy)\.[cm]?[jt]sx?$/;
// Test file names outside JS/TS, so a mature Python, Go, Ruby, JVM, .NET, Rust, PHP, Elixir or Swift repo is not taken for a new project.
export const ANY_LANG_TEST = /(^|\/)(test_[^/]*\.py|[^/]*_test\.(py|go|exs)|[^/]*_spec\.rb|[^/]*Tests?\.(java|kt|cs|php|swift)|tests\/[^/]*\.rs)$/;
const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|py|go|rb|java|kt|cs|rs|php|swift|ex|exs)$/;
const NOT_CODE_DIR = /(^|\/)(dist|build|out|vendor|node_modules|coverage|test|tests|e2e|__tests__)\//;

/** A test by name, or a code file under `__tests__/` at any depth (Jest's convention, no `.test.` in the name). */
export const isTestFile = (path: string) =>
  TEST_FILE.test(path) || ANY_LANG_TEST.test(path) || (/(^|\/)__tests__\//.test(path) && CODE_FILE.test(path));

/** Code a test count or check looks at: not a test, not built or vendored output, not a helper or fixture folder. */
export const isCodeFile = (path: string) =>
  CODE_FILE.test(path) && !isTestFile(path) && !NOT_CODE_DIR.test(path) && !basename(path).includes('.min.');

export interface Plan { feature: string; paths: string[]; hasSection: boolean }

/**
 * Plan lines of a SPEC's `## Tests`: only lines starting with "- `" count (`Assumed:` and the like do not). A trailing `/`
 * is a folder; `./` and backslashes are normalised. A glob stays literal, so it matches no file.
 */
export function parsePlan(specText: string): { paths: string[]; hasSection: boolean } {
  const paths: string[] = [];
  let hasSection = false;
  let inside = false;
  for (const line of specText.split('\n')) {
    if (line.startsWith('## ')) {
      inside = /^## Tests\b/.test(line);
      if (inside) hasSection = true;
      continue;
    }
    const m = /^- `([^`]+)`/.exec(line);
    if (!inside || !m) continue;
    const p = m[1].replace(/\\/g, '/').replace(/^(\.\/)+/, '');
    if (p) paths.push(p);
  }
  return { paths, hasSection };
}

/** Every features/<slug>/SPEC.md in the working tree, parsed. */
export function readPlans(root: string): Plan[] {
  const dir = join(root, FLOW_DIR, 'features');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => {
    const { paths, hasSection } = parsePlan(read(root, `${FLOW_DIR}/features/${d.name}/SPEC.md`));
    return { feature: d.name, paths, hasSection };
  });
}

/** Exact and case-sensitive, or under a planned folder at any depth. */
export function isPlanned(path: string, plans: Plan[]): boolean {
  return plans.some((p) => p.paths.some((x) => (x.endsWith('/') ? path.startsWith(x) : path === x)));
}

/** Git-tracked test files that no SPEC's `## Tests` plans. Rules only: no Jev call. */
export function unplannedTests(root: string): string[] {
  let files: string[] = [];
  try { files = execFileSync(gitPath(), ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }).split('\0'); } catch { return []; }
  const plans = readPlans(root);
  return files.filter((f) => isTestFile(f) && !f.split('/').includes('node_modules') && !isPlanned(f, plans));
}

const UNTRACED: Record<'untraced', JevQuestion> = {
  untraced: { type: 'noul', instructions: 'Do several tests in this test file check behaviour that no line of this SPEC (Interface, Constraints, Acceptance) asks for?' },
};
const REPEATS: Record<'repeats', JevQuestion> = {
  repeats: { type: 'noul', instructions: 'Do most tests in the second test file check what tests in the first test file already check?' },
};

export interface TestFlag { file: string; kind: 'untraced' | 'repeats' | 'unchecked'; score: number; other?: string }

function clip(s: string, tokens = PART_TOKENS): string {
  let n = s.length;
  while (n > 0 && estimateTokens(s.slice(0, n)) > tokens) n = Math.floor(n * 0.8);
  return s.slice(0, n);
}

const read = (root: string, f: string) => { try { return readFileSync(join(root, f), 'utf8'); } catch { return ''; } };

/** Tracked test files, each with the feature whose slug is one of its folder names (none when no folder matches). */
export function testFiles(root: string): { file: string; feature?: string }[] {
  let files: string[] = [];
  try { files = execFileSync(gitPath(), ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }).split('\0'); } catch { return []; }
  const dir = join(root, FLOW_DIR, 'features');
  const features = new Set(existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : []);
  return files.filter((f) => TEST_FILE.test(f) && !f.split('/').includes('node_modules'))
    .map((file) => ({ file, feature: file.split('/').slice(0, -1).find((s) => features.has(s)) }));
}

const terms = (s: string) => new Set([
  ...(s.match(/[A-Za-z_][\w/.-]{3,}/g) ?? []).map((w) => w.toLowerCase()),
  ...[...s.matchAll(/(?=([　-鿿]{2}))/g)].map((m) => m[1]),
]);

/**
 * The SPEC sections a test should trace to. A big SPEC (22k tokens seen in practice) does not fit beside the test, and a
 * clipped one hides the lines the test traces to, so then only the lines sharing a word or a CJK pair with the test go,
 * the most shared first, kept in SPEC order.
 */
export function specParts(spec: string, test: string, tokens = SPEC_TOKENS): string {
  const parts = spec.split(/^(?=## )/m).filter((s) => /^## (Interface|Constraints|Acceptance)\b/.test(s)).join('');
  if (estimateTokens(parts) <= tokens) return parts;
  const want = terms(test);
  const lines = parts.split('\n').map((line, i) => ({ line, i, hits: line.startsWith('## ') ? Infinity : [...terms(line)].filter((w) => want.has(w)).length }));
  const keep = new Set<number>();
  let used = 0;
  for (const l of [...lines].filter((l) => l.hits > 0).sort((a, b) => b.hits - a.hits)) {
    const n = estimateTokens(l.line) + 1;
    if (used + n > tokens) continue;
    keep.add(l.i);
    used += n;
  }
  return lines.filter((l) => keep.has(l.i)).map((l) => l.line).join('\n');
}

/** Same folder, and one name is the other's stem plus a suffix: `windows` and `windows-hardening`, `auth` and `auth-language`. */
export function relatedPairs(files: string[]): [string, string][] {
  const stem = (f: string) => basename(f).replace(TEST_FILE, '');
  const out: [string, string][] = [];
  for (const a of files) for (const b of files) {
    if (a === b || dirname(a) !== dirname(b)) continue;
    if (stem(b).startsWith(`${stem(a)}-`) || stem(b).startsWith(`${stem(a)}.`)) out.push([a, b]);
  }
  return out;
}

const noul = (r: Awaited<ReturnType<typeof evaluate>> | null, k: string) => {
  const a = r?.ok ? r.answers[k] : undefined;
  return a?.type === 'noul' && typeof a.noul === 'number' ? a.noul : NaN;
};

/** One Jev request per test file of a feature and one per related pair, sequentially. A failed call is `unchecked`. */
export async function screenTests(root: string, ctx: EvalCtx): Promise<{ flags: TestFlag[]; files: number; pairs: number }> {
  const all = testFiles(root);
  const flags: TestFlag[] = [];
  let screened = 0;
  for (const { file, feature } of all) {
    if (!feature) continue;
    const test = clip(maskSensitiveState(read(root, file))); // mask before clipping: a key cut at the clip point no longer matches its pattern
    const spec = specParts(read(root, `${FLOW_DIR}/features/${feature}/SPEC.md`), test);
    // Headings alone (no section, or a big SPEC with no line sharing a word with the test): Jev would judge an empty SPEC.
    if (!spec.split('\n').some((l) => l.trim() && !l.startsWith('## '))) continue;
    screened++;
    const state = maskSensitiveState(`SPEC of feature ${feature} (Interface, Constraints, Acceptance):\n${spec}\n\nTest file ${file}:\n${test}`);
    const p = noul(await evaluate({ state, questions: UNTRACED }, ctx).catch(() => null), 'untraced');
    if (Number.isNaN(p)) flags.push({ file, kind: 'unchecked', score: 0 });
    else if (p >= UNTRACED_MIN) flags.push({ file, kind: 'untraced', score: p });
  }
  const pairs = relatedPairs(all.map((f) => f.file));
  for (const [a, b] of pairs) {
    const state = maskSensitiveState(`First test file ${a}:\n${clip(maskSensitiveState(read(root, a)))}\n\nSecond test file ${b}:\n${clip(maskSensitiveState(read(root, b)))}`);
    const p = noul(await evaluate({ state, questions: REPEATS }, ctx).catch(() => null), 'repeats');
    if (Number.isNaN(p)) flags.push({ file: b, kind: 'unchecked', score: 0, other: a });
    else if (p >= REPEATS_MIN) flags.push({ file: b, kind: 'repeats', score: p, other: a });
  }
  return { flags, files: screened, pairs: pairs.length };
}

export function renderTests(r: { flags: TestFlag[]; files: number; pairs: number }, lang: Lang = 'en'): string[] {
  const zh = lang === 'zh-TW';
  const head = zh ? `[cto] 測試篩檢：${r.files} 個 feature 測試檔、${r.pairs} 組相近檔，Jev 標出 ${r.flags.filter((f) => f.kind !== 'unchecked').length} 個（只是篩選，交給 agent 細看、由使用者決定）`
    : `[cto] Test screen: ${r.files} feature test files, ${r.pairs} related pairs; Jev flagged ${r.flags.filter((f) => f.kind !== 'unchecked').length} (a screen only: an agent reads them, the user decides)`;
  const rows = [...r.flags].sort((a, b) => b.score - a.score).map((f) =>
    f.kind === 'untraced' ? `  ${f.file}  ${zh ? '有測試對不到 SPEC' : 'tests no SPEC line asks for'} (${f.score.toFixed(2)})`
    : f.kind === 'repeats' ? `  ${f.file}  ${zh ? '大多重複' : 'mostly repeats'} ${f.other} (${f.score.toFixed(2)})`
    : `  ${f.file}  ${zh ? 'Jev 無法判斷，請人工看' : 'Jev unavailable; check by hand'}${f.other ? ` (vs ${f.other})` : ''}`);
  return [head, ...rows];
}

function renderUnplanned(files: string[], lang: Lang): string[] {
  const zh = lang === 'zh-TW';
  if (!files.length) return [zh ? '[cto] 未規劃的測試檔：無' : '[cto] Unplanned test files: none'];
  return [zh ? `[cto] 未規劃的測試檔（不在任何 SPEC 的 ## Tests 裡）：${files.length}`
    : `[cto] Unplanned test files (not in any SPEC's ## Tests): ${files.length}`, ...files.map((f) => `  ${f}`)];
}

/** stdout split on NUL (`-z`), or undefined when git fails: an error and an empty answer must not look the same. */
const gitZ = (root: string, args: string[]): string[] | undefined => {
  try { return execFileSync(gitPath(), args, { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean); } catch { return undefined; }
};

/** The last release: the newest v* tag (the same lookup as the flow metrics), else the merge-base with the first protected branch (or main). Undefined when neither exists. */
function releaseBase(root: string, cfg: CtoConfig): string | undefined {
  const git = (args: string[]) => {
    try { return execFileSync(gitPath(), args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined; } catch { return undefined; }
  };
  return lastReleaseTag(root) ?? git(['merge-base', 'HEAD', cfg.protected_branches[0] ?? 'main']);
}

const normPath = (p: string) => p.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
/** A `(files:)` entry matches a changed file equal to it, or a file under it when the entry is a folder. */
const touched = (files: string[], changed: string[]) => files.some((f) => {
  const p = normPath(f);
  return changed.some((c) => c === p || c.startsWith(`${p}/`));
});

/** A word that names a path: it contains `/` or ends in a file extension. `-x` flags are never paths. */
const isPathToken = (w: string) => !w.startsWith('-') && (w.includes('/') || /\.[A-Za-z0-9]+$/.test(w));
const folderIsTests = (dir: string, tracked: string[]) => {
  const files = tracked.filter((f) => f.startsWith(`${dir}/`));
  return files.length > 0 && files.every(isTestFile);
};

const andParts = (s: string) => s.split('&&').map((p) => p.trim().replace(/\s+/g, ' '));
// shortcut: only a build counts as an extra step beside the suite; widen if a repo's acceptance adds another setup step.
const BUILD_STEP = /^(?:(?:npm|pnpm|yarn) run build|(?:npx )?tsc)(?: |$)/;

/** The test_command's `&&` parts appear in order in cmd, and every other part is a build step. */
function runsSuite(cmd: string, testCommand: string): boolean {
  const c = andParts(cmd), t = andParts(testCommand);
  for (let i = 0; i + t.length <= c.length; i++) {
    if (t.every((p, j) => c[i + j] === p) && [...c.slice(0, i), ...c.slice(i + t.length)].every((p) => BUILD_STEP.test(p))) return true;
  }
  return false;
}

/** In the full suite: the test_command, alone or beside build steps, or a command whose every path token is a test file or a folder of only test files. */
function inFullSuite(cmd: string, testCommand: string, tracked: string[]): boolean {
  if (testCommand && runsSuite(cmd, testCommand)) return true;
  const paths = cmd.split(/\s+/).map((w) => w.replace(/^["']+|["']+$/g, '')).filter(isPathToken).map(normPath);
  return paths.length > 0 && paths.every((p) => isTestFile(p) || folderIsTests(p, tracked));
}

/** An end-to-end command: it names playwright or cypress, or a path under an `e2e/` folder. */
// An e2e folder as a path part (`e2e/`, `--dir=e2e/`, `tests\e2e\x`), the bare word, or a script name part (`test:e2e`); `e2e.mjs` is a file, not the folder.
const isE2eCommand = (cmd: string) => /\b(playwright|cypress)\b/.test(cmd) || /(^|[\s"'/\\=:])e2e([\s"'/\\:]|$)/.test(cmd);

/** Files changed since the last release: committed since it, uncommitted, and untracked. Undefined when no release base is found. */
function changedSinceRelease(root: string, cfg: CtoConfig): string[] | undefined {
  const base = releaseBase(root, cfg);
  if (!base) return undefined;
  return [
    ...gitZ(root, ['diff', '--name-only', '--no-renames', '-z', `${base}..HEAD`]) ?? [],
    ...gitZ(root, ['diff', '--name-only', '--no-renames', '-z', 'HEAD']) ?? [],
    ...gitZ(root, ['ls-files', '-z', '--others', '--exclude-standard']) ?? [],
  ].map(normPath);
}

// shortcut: only the `Review finding (` marker counts; older findings in free wording are not listed, since phrase matching also caught feature tasks ("from the review screen").
const isFindingText = (text: string) => text.startsWith('Review finding (');

/** Open P2/P3 review-finding tasks of the features this release covers (a task's (files:) changed since the last release): the cleanup wave to run before the merge. None in prototype, where findings below P1 are not tasks. */
export function openFindings(root: string, cfg: CtoConfig): { id: string; text: string }[] {
  if (cfg.stage === 'prototype') return [];
  const tasks = loadTasks(root);
  const open = tasks.filter((t) => !t.done && !isDropped(t) && t.priority !== 'P1' && isFindingText(t.text) && !(t.accept && isManualAccept(t.accept)));
  const changed = open.length ? changedSinceRelease(root, cfg) : undefined;
  if (!changed) return [];
  const covered = new Set(tasks.filter((t) => touched(t.files, changed)).map((t) => t.feature));
  return open.filter((t) => covered.has(t.feature)).map((t) => ({ id: t.id, text: t.text }));
}

/** Ticked tasks whose (files:) changed since the last release and whose acceptance command is not in the full suite. */
export function rerunAcceptance(root: string, cfg: CtoConfig): { id: string; accept: string }[] {
  const candidates = loadTasks(root).filter((t) => t.done && !!t.accept && !isManualAccept(t.accept) && !isDropped(t));
  const changed = candidates.length ? changedSinceRelease(root, cfg) : undefined;
  if (!changed) return [];
  const tracked = gitZ(root, ['ls-files', '-z']) ?? [];
  const testCommand = cfg.test_command.trim() || detectTestCommand(root);
  return candidates
    .filter((t) => touched(t.files, changed) && !inFullSuite(t.accept!.trim(), testCommand, tracked))
    .filter((t) => cfg.stage !== 'prototype' || !isE2eCommand(t.accept!)) // no e2e runs before the UI is final
    .map((t) => ({ id: t.id, accept: t.accept! }));
}

/** The Flow section: this release against the one before. Nothing when git or a REVIEW.md cannot be read. */
export function renderFlow(f: FlowMetrics | undefined, lang: Lang = 'en'): string[] {
  if (!f) return [];
  const head = f.tag
    ? tr(lang, 'flow_metrics_head', { tag: f.tag, before: f.prevTag ? `${f.prevTag}..${f.tag}` : tr(lang, 'flow_metrics_before_up_to', { tag: f.tag }) })
    : tr(lang, 'flow_metrics_head_days');
  const num = (v?: number) => (v === undefined ? '-' : v.toFixed(1)); // undefined: no review in this period
  const rows = METRIC_KEYS.map((k) => {
    const cur = `  ${METRIC_NAMES[k]}  ${num(f.current.avg[k])}`;
    if (!f.comparable) return cur;
    const prev = f.previous.avg[k] === undefined ? 'n/a' : num(f.previous.avg[k]); // long turns of a period no warning covers
    return `${cur}  ${tr(lang, 'flow_metrics_row', { prev })}${f.worse[k] ? `  ${tr(lang, 'flow_metrics_worse')}` : ''}`;
  });
  return [`${head}${f.comparable ? '' : tr(lang, 'flow_metrics_few')}`, ...rows];
}

/** `cto tests`: the rule-based unplanned list first (when test_plan is on), then the Jev screen, saved with cooldowns as `cto docs` does, then the acceptance to re-run (printed only when there is some). */
export async function runTests(root: string, lang: Lang): Promise<string[]> {
  const cfg = loadConfig(root);
  const head = cfg.test_plan ? renderUnplanned(unplannedTests(root), lang) : [];
  const brain = loadBrain(root);
  const r = await screenTests(root, { brain, lang, timeoutMs: 5000, notices: new Set() });
  saveKeeping(root, brain);
  const rerun = rerunAcceptance(root, cfg);
  const rerunLines = rerun.length ? [tr(lang, 'tests_rerun', { list: rerun.map((x) => `  ${x.id}  ${x.accept}`).join('\n') })] : [];
  const findings = openFindings(root, cfg);
  const findingLines = findings.length ? [tr(lang, 'tests_findings', { list: findings.map((x) => `  ${x.id}  ${x.text.slice(0, 100)}`).join('\n') })] : [];
  const flowLines = existsSync(join(root, FLOW_DIR)) ? renderFlow(flowMetrics(root, brain, new Date()), lang) : [];
  return [...head, ...renderTests(r, lang), ...rerunLines, ...findingLines, ...flowLines];
}
