import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { freshErrors, gitPath, loadBrain, loadConfig, type Brain } from './brain.js';
import { componentUsage, componentsOf, specComponents, type ComponentUse } from './components.js';
import { FEATURE_FILES, FLOW_DIR, docStatus, featureIndex, isFinding, listFeatures, loadTasks, openTasks, parallelTasks, writeIndex, type Task } from './flow.js';
import { t as tr, type Lang } from './i18n.js';
import { loadLessons, packageManager, rankLessons, type Lesson } from './lessons.js';
import { flowMetrics, type Key, METRIC_KEYS } from './metrics.js';
import { isCodeFile, isTestFile, parsePlan } from './tests.js';
import { BOX, isManualAccept } from './turn.js';

// `cto brief`: what an agent should know before it starts working in this repo. Read by agents (Claude Code gets it
// at SessionStart), so it is English only and fits on one screen.

/** Terminal columns: CJK and full-width characters take two. Lives here, not in setupui.ts, so the hook path never loads clack. */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/;
export const displayWidth = (s: string) => [...s].reduce((w, ch) => w + (WIDE.test(ch) ? 2 : 1), 0);

const git = (cwd: string, ...args: string[]) => {
  try { return execFileSync(gitPath(), args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
};

/** The command that verifies this repo, from .cto.json or the project files. Empty when unknown. */
export function detectTestCommand(root: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const script = pkg?.scripts?.test;
    if (typeof script === 'string' && !/no test specified/.test(script)) return `${packageManager(root)} test`;
  } catch { /* not a node project */ }
  const has = (f: string) => existsSync(join(root, f));
  if (has('Makefile') && /^test:/m.test(readFileSync(join(root, 'Makefile'), 'utf8'))) return 'make test';
  if (has('pytest.ini') || has('conftest.py') || (has('pyproject.toml') && /pytest/.test(readFileSync(join(root, 'pyproject.toml'), 'utf8')))) return 'pytest';
  if (has('Cargo.toml')) return 'cargo test';
  if (has('go.mod')) return 'go test ./...';
  return '';
}

/** Unchecked "- [ ]" items in tracked markdown files, by file. The flow's own docs are listed by flowLines instead. */
export function openPlanItems(root: string): { file: string; items: string[] }[] {
  const files = git(root, 'ls-files', '-z', '--', '*.md', '*.mdx').split('\0').filter((f) => f && !f.startsWith(`${FLOW_DIR}/`));
  const out: { file: string; items: string[] }[] = [];
  for (const file of files) {
    let text = '';
    try { text = readFileSync(join(root, file), 'utf8'); } catch { continue; }
    if (text.length > 200_000) continue;
    // Boxes inside ``` fences are examples (a README showing a plan), not plan items.
    let fenced = false;
    const items = text.split(/\r?\n/).flatMap((l) => {
      if (/^\s*(```|~~~)/.test(l)) { fenced = !fenced; return []; }
      const m = fenced ? null : BOX.exec(l);
      return m && m[2] === ' ' ? [m[3].trim()] : [];
    });
    if (items.length) out.push({ file, items });
  }
  return out;
}

const overlaps = (a: string[], b: string[]) => a.some((x) => b.some((y) => x.startsWith(y) || y.startsWith(x)));
const unknownCount = (path: string) => {
  try { return readFileSync(path, 'utf8').split(/\r?\n/).filter((l) => /\(unknown\)|unknown\s*$/.test(l)).length; } catch { return 0; }
};

// Fixed headings, as the flow skill (FLOW_SKILL_TEXT in skill.ts) names them.
const HEADINGS: [string, string[]][] = [
  ['PRODUCT.md', ['一句話', '使用者角色', '怎麼賺錢', '方案與限制', '不做的事', '設計約束']],
  ['ARCHITECTURE.md', ['技術棧', '目錄地圖', '外部服務與資料', '驗證指令', '不變的原則']],
  ['UX.md', ['頁面地圖', '主要路徑', '設計原則', '來源']],
];
const readUx = (root: string): string | undefined => {
  try { return readFileSync(join(root, FLOW_DIR, 'UX.md'), 'utf8'); } catch { return undefined; }
};
/** The backticked identifier of each `- `x`` line under `## <heading>`, up to the next `## `. */
export const pagesUnder = (text: string, heading: string): string[] => {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^##\\s*${heading}\\s*$`).test(l));
  if (start < 0) return [];
  const body = lines.slice(start + 1);
  const end = body.findIndex((l) => /^##\s/.test(l));
  return (end < 0 ? body : body.slice(0, end)).flatMap((l) => {
    const m = /^- `([^`]+)`/.exec(l);
    return m ? [m[1]] : [];
  });
};
const NOT_CODE = new Set(['node_modules', 'dist', 'build', 'docs', 'test', 'tests', '__tests__', 'coverage']);
const ISSUE_CAP = 12;

/** Consistency problems in the flow docs, one per line, in `lang` (English by default; the zh-TW strings are the only localized ones). Empty when the repo does not use the flow or all is well. */
export function flowIssues(root: string, lang: Lang = 'en', usage?: ComponentUse[]): string[] {
  if (!existsSync(join(root, FLOW_DIR, 'features'))) return [];
  const out: string[] = [];
  const testPlan = loadConfig(root).test_plan;
  // `file` is relative to docs/cto_jev; a missing file is reported by the feature-file check, not here.
  const headings = (file: string, names: string[]) => {
    let text: string;
    try { text = readFileSync(join(root, FLOW_DIR, file), 'utf8'); } catch { return; }
    const miss = names.filter((h) => !new RegExp(`^##\\s*${h}\\s*$`, 'm').test(text));
    if (miss.length) out.push(`${file}: missing heading ${miss.map((h) => `## ${h}`).join(', ')}`);
  };
  const features = listFeatures(root);
  const ux = readUx(root);
  // A component check needs DESIGN.md's ## 元件; the done check reads imports only of done features whose SPEC names a component.
  // A caller that already has the full componentUsage (the dashboard) passes it, so the (files:) scopes are walked once.
  const design = componentsOf(root);
  const namesComponent = (slug: string) => {
    try { return specComponents(readFileSync(join(root, FLOW_DIR, 'features', slug, 'SPEC.md'), 'utf8')).length > 0; } catch { return false; }
  };
  const doneNamed = design ? featureIndex(root).filter((r) => r.status === 'done' && namesComponent(r.slug)).map((r) => r.slug) : [];
  const comps = usage ?? (design ? componentUsage(root, doneNamed) : []);
  const done = new Set(doneNamed);
  for (const slug of features) {
    const missing = FEATURE_FILES.filter((f) => !existsSync(join(root, FLOW_DIR, 'features', slug, f)));
    if (missing.length) out.push(`features/${slug}: missing ${missing.join(', ')}`);
  }
  const tasks = loadTasks(root);
  // No "(files:) not found" check: a task's files do not exist until it is done, and a done task may have deleted them.
  // Directories under src/ that no task's (files:) entry points into. Without src/ the repo root holds too much that is
  // not feature code (target/, vendor/, scripts/, cmd/) to call any of it an orphan.
  const owned = tasks.flatMap((t) => t.files.map((f) => `${f.replace(/\\/g, '/')}/`));
  const orphans = !existsSync(join(root, 'src')) ? [] : readdirSync(join(root, 'src'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !NOT_CODE.has(d.name))
    .map((d) => `src/${d.name}/`)
    .filter((dir) => !owned.some((f) => f.startsWith(dir)))
    .sort();
  if (orphans.length > 3) out.push(`${orphans.join(', ')} belong to no feature`);
  else for (const dir of orphans) out.push(`${dir} belongs to no feature`);
  // A wave runs only e2e/<slug>/ of the features it touches; a test outside every feature folder (in the e2e/ root, or a
  // flat e2e/tests/) is run by none of them. Whole-app checks go to e2e/platform/, so a split leaves only helpers outside.
  // Quiet when the user chose flat (e2e_folders false) or said yes and the split task is still open, so the question is
  // not asked twice. The task is known by its text (parseTasks has already dropped its (Pn)): other open tasks (a
  // harness, a finding) also own e2e/.
  // shortcut: only a top-level e2e/ is looked at, not a playwright testDir elsewhere; read the config if a repo needs it.
  const splitOpen = tasks.some((t) => !t.done && /^split the end-to-end tests into feature folders/i.test(t.text.trim()));
  // Folder names match slugs exactly: a wave runs e2e/<slug>/, so e2e/UI/ for slug ui would never run on a case-sensitive
  // checkout. Reporting it asks for the rename instead.
  const homes = new Set([...features, 'platform']);
  // shortcut: fixtures and node_modules are never walked (a fixture app keeps its own unit tests there), so a spec filed inside a fixtures folder is not flagged; upgrade when a repo keeps specs there.
  const list = (dir: string) => { try { return readdirSync(join(root, dir), { withFileTypes: true }); } catch { return []; } }; // an unreadable folder (a root-owned volume) must not crash brief
  const testsIn = (dir: string, rel: string): string[] => list(dir).flatMap((d) => {
    if (d.isDirectory()) return d.name.startsWith('.') || d.name === 'node_modules' || d.name === 'fixtures' || (!rel && homes.has(d.name)) ? [] : testsIn(`${dir}/${d.name}`, `${rel}${d.name}/`);
    return d.isFile() && /\.(spec|test|cy)\.[cm]?[jt]sx?$/.test(d.name) ? [`${rel}${d.name}`] : [];
  });
  const loose = splitOpen || !loadConfig(root).e2e_folders || !existsSync(join(root, 'e2e')) ? [] : testsIn('e2e', '').sort();
  if (loose.length) out.push(`e2e/: ${loose.length} test file${loose.length > 1 ? 's' : ''} not in a feature folder (${loose.slice(0, 3).join(', ')}${loose.length > 3 ? ', …' : ''}): ask in the run's final report menu, never mid-run, whether to split them into e2e/<feature slug>/`);
  for (const slug of features) {
    headings(`features/${slug}/SPEC.md`, ['Interface', 'Constraints', 'Internals']);
    headings(`features/${slug}/CONCEPT.md`, ['目的']);
    // Without UX.md there is no page map to check against, so the CONCEPT pages are not compared.
    if (ux !== undefined) {
      let concept = '';
      try { concept = readFileSync(join(root, FLOW_DIR, 'features', slug, 'CONCEPT.md'), 'utf8'); } catch { /* reported as a missing file above */ }
      const map = pagesUnder(ux, '頁面地圖');
      for (const page of pagesUnder(concept, '頁面')) if (!map.includes(page)) out.push(`features/${slug}/CONCEPT.md: page ${page} is not in UX.md ## 頁面地圖`);
    }
    // An open task accepted end to end or by eye has no scenario to test against without ## Acceptance, so its test gets invented.
    // shortcut: `\be2e\b` also counts a unit test named e2e-helpers; keeping `test-e2e` and `e2e-ci` scripts matters more, and a false hit only lists this issue.
    const userFacing = tasks.some((t) => t.feature === slug && !t.done && (/\be2e\b|playwright|cypress/i.test(t.accept ?? '') || isManualAccept(t.accept)));
    let spec = '';
    try { spec = readFileSync(join(root, FLOW_DIR, 'features', slug, 'SPEC.md'), 'utf8'); } catch { /* reported as a missing file above */ }
    if (design) {
      for (const name of specComponents(spec)) if (!design.some((c) => c.name === name)) out.push(`features/${slug}/SPEC.md: component ${name} is not in DESIGN.md ## 元件`);
      for (const c of comps) if (c.plannedBy.includes(slug) && done.has(slug) && !c.usedBy.includes(slug)) out.push(`features/${slug}: component ${c.name} is in SPEC 元件: but not imported`);
    }
    if (userFacing && spec && !/^##\s*Acceptance\s*$/m.test(spec)) out.push(`features/${slug}/SPEC.md: open user-facing tasks but no ## Acceptance scenarios to test`);
    // Only a command-accepted open task asks for a plan; a SPEC that is missing is the missing-file check's issue.
    const commanded = tasks.some((t) => t.feature === slug && !t.done && !!t.accept && !isManualAccept(t.accept));
    if (testPlan && commanded && existsSync(join(root, FLOW_DIR, 'features', slug, 'SPEC.md')) && !parsePlan(spec).hasSection) out.push(tr(lang, 'flow_missing_tests', { slug }));
  }
  for (const [file, names] of HEADINGS) headings(file, names);
  return out.length > ISSUE_CAP ? [...out.slice(0, ISSUE_CAP), `… ${out.length - ISSUE_CAP} more`] : out;
}

/** How many issues a (possibly capped) flowIssues list stands for. */
export function issueTotal(issues: string[]): number {
  const more = /^… (\d+) more$/.exec(issues[issues.length - 1] ?? '');
  return more ? ISSUE_CAP + Number(more[1]) : issues.length;
}

const TESTS_FILES_MAX = 3000; // more test and code files than this: count files, do not read them

const trackedFiles = (root: string): string[] => {
  try { return execFileSync(gitPath(), ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean); } catch { return []; }
};

/** `\n` count, plus one when the last line has no `\n`; an empty file is 0. A tracked file gone from the working tree is 0. */
export function lineCount(path: string): number {
  let buf: Buffer;
  try { buf = readFileSync(path); } catch { return 0; }
  if (!buf.length) return 0;
  let n = 0;
  for (let i = buf.indexOf(0x0a); i !== -1; i = buf.indexOf(0x0a, i + 1)) n++; // indexOf runs in native code; a per-byte loop does not
  return buf[buf.length - 1] === 0x0a ? n : n + 1;
}

/**
 * The test-versus-code volume line, with `!!` and its sentences in prototype when the tests outnumber the code. Empty when
 * both sides have no lines. Over TESTS_FILES_MAX files the counts are of files and nothing is read.
 */
export function testsLines(root: string, prototype: boolean, testPlan: boolean, lang: Lang = 'en'): string[] {
  const files = trackedFiles(root);
  const tests = files.filter(isTestFile);
  const code = files.filter(isCodeFile);
  let line: string;
  let over: boolean;
  if (tests.length + code.length > TESTS_FILES_MAX) {
    line = `Tests  ${tests.length} / ${code.length} files`;
    over = tests.length > code.length;
  } else {
    const t = tests.reduce((n, f) => n + lineCount(join(root, f)), 0);
    const c = code.reduce((n, f) => n + lineCount(join(root, f)), 0);
    if (!t && !c) return [];
    line = `Tests  ${t} / ${c} lines${c ? ` (${(t / c).toFixed(1)}×)` : ''}`;
    over = t > c;
  }
  if (!prototype || !over) return [line];
  return [`${line}  !!`, `  ${tr(lang, 'brief_tests_over')}`, ...(testPlan ? [] : [`  ${tr(lang, 'brief_tests_plan_off')}`])];
}

/** The development flow (docs/cto_jev/features): Ready and Blocked tasks, pending sign-offs, unknown fields. Empty when the repo does not use it. */
export function flowLines(root: string, lang: Lang = 'en', prototype = false): string[] {
  if (!existsSync(join(root, FLOW_DIR, 'features'))) return [];
  try { writeIndex(root); } catch { /* read-only checkout (CI): brief still reads, it just cannot refresh INDEX.md */ }
  const rows = featureIndex(root);
  const tasks = loadTasks(root);
  const ids = new Set(tasks.map((t) => t.id));
  const open = openTasks(tasks);
  const blocked = open.blocked;
  // P1 before everything, P3 after everything; no tag means P2. Stable, so file order holds within a rank.
  const rank = (t: Task) => (t.priority === 'P1' ? 0 : t.priority === 'P3' ? 2 : 1);
  const ready = [...open.ready].sort((a, b) => rank(a) - rank(b));
  // A finding task below P1 waits while its feature has another Ready task: the feature's findings then run as one cleanup wave.
  // In prototype there is no cleanup wave, so every such finding waits for build.
  const held = (t: Task) => isFinding(t) && t.priority !== 'P1' && (prototype || ready.some((o) => o.feature === t.feature && !isFinding(o)));
  const waiting = ready.filter(held);
  // The rest of the finding tasks below P1 (their feature has no other Ready task) run alone, one cleanup wave per feature.
  const cleanup = ready.filter((t) => isFinding(t) && t.priority !== 'P1' && !held(t));
  const waves = new Map<string, Task[]>();
  for (const t of cleanup) waves.set(t.feature, [...(waves.get(t.feature) ?? []), t]);
  const runnable = ready.filter((t) => !held(t) && !cleanup.includes(t));
  const together = parallelTasks(runnable);
  const idW = Math.max(8, ...tasks.map((t) => t.id.length));
  // Nothing truncated: the text and the acceptance command are what the agent dispatches and runs.
  const line = (t: Task, rest: string) => `  ${t.id.padEnd(idW)}  ${(t.priority ? `${t.priority} ` : '') + t.text}  ${rest}`;
  const readyLine = (t: Task, group: Task[]) => {
    const first = group.includes(t) ? undefined : group.find((o) => overlaps(o.files, t.files));
    const note = t.seq ? '  (seq: runs alone)' : !t.files.length ? '  (no files: runs alone; add (files:))' : first ? `  (overlaps ${first.id}: run after)` : '';
    return line(t, `files ${t.files.join(', ') || '-'}  accept: ${t.accept ?? '-'}${note}`);
  };

  const counts = (['active', 'planned', 'done'] as const).filter((s) => rows.some((r) => r.status === s)).map((s) => `${rows.filter((r) => r.status === s).length} ${s}`);
  // UX.md is signed in build only; in prototype it stays draft and is not listed.
  const ux = prototype ? undefined : readUx(root);
  const uxPending = ux !== undefined && docStatus(ux) !== 'approved' ? [`UX.md (${docStatus(ux)})`] : [];
  const pending = [...rows.filter((r) => r.signoff !== 'approved').map((r) => `${r.slug} (concept ${r.signoff})`), ...uxPending];
  const L = ['', ['Features', String(rows.length), ...counts, ...(pending.length ? [`sign-off pending: ${pending.join(', ')}`] : [])].join(' · ')];

  const readyCount = runnable.length + cleanup.length;
  L.push('', readyCount
    ? `Ready · ${readyCount}${together.length > 1 ? ` (run together: ${together.map((t) => t.id).join(', ')})` : ''}`
    : `Ready · none${tasks.length ? '' : ` · add tasks to ${FLOW_DIR}/features/<slug>/TASKS.md`}`);
  for (const t of runnable) L.push(readyLine(t, together));
  for (const [feature, wave] of waves) {
    L.push(`Cleanup wave · ${feature} · ${wave.map((t) => t.id).join(', ')}`);
    const waveTogether = parallelTasks(wave);
    for (const t of wave) L.push(readyLine(t, waveTogether));
  }
  if (waiting.length) {
    L.push('', `Waiting · findings · ${waiting.length}`);
    for (const t of waiting) L.push(line(t, prototype ? 'waits for build' : "runs as one cleanup wave after the feature's other tasks"));
  }
  if (blocked.length) {
    L.push('', `Blocked · ${blocked.length}`);
    for (const b of blocked.slice(0, 8)) L.push(line(b.task, `waiting on ${b.waitingOn.map((id) => (ids.has(id) ? id : `${id} (missing)`)).join(', ')}`));
    if (blocked.length > 8) L.push(`  … ${blocked.length - 8} more`);
  }
  const issues = flowIssues(root, lang);
  if (issues.length) L.push('', `Flow issues · ${issueTotal(issues)}`, ...issues.map((i) => `  ${i}`));
  const unknown = ['PRODUCT.md', 'ARCHITECTURE.md'].map((f) => [f, unknownCount(join(root, FLOW_DIR, f))] as const).filter(([, n]) => n > 0);
  if (unknown.length) L.push('', `Unknown fields · ${unknown.map(([f, n]) => `${f} ${n}`).join(' · ')}`);
  return L;
}

const ago = (iso: string, now: number) => {
  const mins = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  return mins < 60 ? `${mins}m ago` : mins < 1440 ? `${Math.round(mins / 60)}h ago` : `${Math.round(mins / 1440)}d ago`;
};

export function lessonLines(l: Lesson, now: number): string[] {
  const mark = !l.fix ? '!!' : l.seen > 1 ? '! ' : '- ';
  const how = l.fix ? `fixed by editing ${l.fix.files.join(', ')} · verified by ${l.fix.verified_by}` : 'UNRESOLVED';
  return [
    `  ${mark} ${l.command.padEnd(16).slice(0, 16)} ${l.error[0] ?? ''}`,
    `                    seen ${l.seen}x · last ${ago(l.last_at, now)} · ${how}${l.note ? ` · note: ${l.note}` : ''}`,
  ];
}

const SHORT: Record<Key, string> = { rounds: 'rounds', p1: 'P1', p23: 'P2+P3', left: 'left', longTurns: 'long turns' };

/**
 * The Flow line under Flow issues. Empty without docs/cto_jev/, when the metrics cannot be read, or when this period has
 * no review and no long turn. A period with no reviews shows `-` for every average.
 */
export function flowLine(root: string, brain: Brain, now: number): string {
  if (!existsSync(join(root, FLOW_DIR))) return '';
  const m = flowMetrics(root, brain, new Date(now));
  if (!m) return '';
  if (!m.current.reviews && !m.current.turns) return '';
  const avg = (k: Key) => m.current.avg[k]?.toFixed(1) ?? '-';
  const label = m.tag ? `since ${m.tag}` : 'last 14 days';
  // "per review" is said once; the short names keep the SPEC's example within 120 columns.
  return `Flow ${label} · ${m.current.reviews} reviews · per review: ${METRIC_KEYS.map((k) => `${SHORT[k]} ${avg(k)}`).join(' · ')}`;
}

export function brief(root: string, now = Date.now(), lang: Lang = 'en'): string[] {
  const cfg = loadConfig(root);
  const brain = loadBrain(root);
  const name = root.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  const branch = git(root, 'rev-parse', '--abbrev-ref', 'HEAD');
  const dirty = git(root, 'status', '--porcelain').split('\n').filter(Boolean).length;
  const L = [`[cto] brief · ${name}${branch ? ` · ${branch}` : ''} · ${dirty} files uncommitted`, ''];

  L.push(`Sprint goal   ${cfg.sprint_goal.trim() || '(none set in .cto.json)'}`);
  const test = cfg.test_command.trim() || detectTestCommand(root);
  L.push(`Verify with   ${test || '(unknown: set test_command in .cto.json)'}${test && !cfg.test_command.trim() ? '   (detected; pin it as test_command in .cto.json)' : ''}`);

  if (cfg.stage === 'prototype') L.push('Stage         prototype: get the main path running for the user; tests stay light; P2/P3 review findings wait for build, even when listed Ready (see Stage in the cto-jev skill)');
  L.push(...testsLines(root, cfg.stage === 'prototype', cfg.test_plan, lang));
  L.push(...flowLines(root, lang, cfg.stage === 'prototype'));
  const flow = flowLine(root, brain, now);
  if (flow) L.push('', flow);
  const plans = openPlanItems(root);
  if (plans.length) {
    const total = plans.reduce((n, p) => n + p.items.length, 0);
    L.push('', `Open plan items · ${plans.map((p) => `${p.file} ${p.items.length}`).join(' · ')} · ${total} unchecked`);
    for (const it of plans.flatMap((p) => p.items).slice(0, 5)) L.push(`  - [ ] ${it.slice(0, 100)}`);
    if (total > 5) L.push(`  … ${total - 5} more`);
  }

  const lessons = rankLessons(loadLessons(root));
  if (lessons.length) {
    L.push('', `Lessons from this repo · ${Math.min(5, lessons.length)} of ${lessons.length} · unresolved and frequent first`);
    for (const l of lessons.slice(0, 5)) L.push(...lessonLines(l, now));
  }

  const recent = freshErrors(brain, now);
  L.push('', `Failures in the last 15 min   ${recent.length ? recent.map((e) => e.command.slice(0, 60)).join('; ') : 'none'}`);
  L.push('Guards   secrets · test tampering · destructive commands · loops · unverified done');
  L.push('         Run cto check before committing. Same error twice: change approach.');
  return L;
}
