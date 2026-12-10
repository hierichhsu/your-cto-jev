import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { FLOW_DIR, featureIndex, loadTasks } from './flow.js';

// DESIGN.md's `## 元件`, the SPEC `元件:` line, and which features import which component. The brief's flow issues,
// design drift and the dashboard all read these through here, so they agree on paths and names.

/** Where DESIGN.md may live. designDocPath reads the first one found; designDrift also counts a change to any of them. */
export const DESIGN_DOCS = ['DESIGN.md', 'docs/DESIGN.md', 'docs/cto_jev/DESIGN.md'];

export const designDocPath = (root: string): string | undefined => DESIGN_DOCS.find((f) => existsSync(join(root, f)));

export interface Component { name: string; path: string; story: string | null; line: number }
export interface ComponentUse extends Component { usedBy: string[]; plannedBy: string[] }

const HEADING = /^##\s*元件\s*$/;
const ENTRY = /^- `([^`]+)` `([^`]+)`(?:\s+`(https?:\/\/[^`\s]+)`)?/;

/** The `## 元件` entries of a DESIGN.md text; no such section gives []. `line` is 1-based. */
export function parseComponents(text: string): Component[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => HEADING.test(l));
  if (start < 0) return [];
  const out: Component[] = [];
  for (let i = start + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) {
    const m = ENTRY.exec(lines[i]);
    if (m) out.push({ name: m[1], path: m[2].replace(/\\/g, '/').replace(/^\.\//, ''), story: m[3] ?? null, line: i + 1 });
  }
  return out;
}

/** The DESIGN.md components. undefined when there is no DESIGN.md or it has no `## 元件`: then nothing is checked. */
export function componentsOf(root: string): Component[] | undefined {
  const rel = designDocPath(root);
  if (!rel) return undefined;
  try {
    const text = readFileSync(join(root, rel), 'utf8');
    return text.split(/\r?\n/).some((l) => HEADING.test(l)) ? parseComponents(text) : undefined;
  } catch { return undefined; }
}

/** Names on the SPEC's first `元件:` line, split on `,` or `，`. */
export function specComponents(spec: string): string[] {
  const line = spec.split(/\r?\n/).find((l) => l.startsWith('元件:'));
  return line ? line.slice('元件:'.length).split(/[,，]/).map((s) => s.trim()).filter(Boolean) : [];
}

const CODE = /\.(ts|tsx|js|jsx|mjs|vue|svelte)$/;
const IMPORT = /\b(?:from|import|require)\b\s*\(?\s*['"]([^'"\r\n]+)['"]/g;
const stripExt = (p: string) => p.replace(/\.(tsx?|jsx?|mjs|vue|svelte)$/, '');

/** Code files under one `(files:)` entry: the file itself, or every code file below the directory. */
function scopeFiles(root: string, scope: string): string[] {
  const rel = scope.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!rel) return [];
  try {
    if (statSync(join(root, rel)).isFile()) return CODE.test(rel) ? [rel] : [];
    // Dot folders and node_modules are skipped: a scope never reads installed packages.
    return readdirSync(join(root, rel), { withFileTypes: true }).flatMap((d) =>
      d.name.startsWith('.') || d.name === 'node_modules' ? [] : scopeFiles(root, `${rel}/${d.name}`));
  } catch { return []; }
}

const specsIn = (root: string, file: string): string[] => {
  try { return [...readFileSync(join(root, file), 'utf8').matchAll(IMPORT)].map((m) => m[1]); } catch { return []; }
};

/** Whether an import specifier in `file` reaches the component at `comp` (its repo path). Relative paths resolve from the file; `@/`/`~/` strip to a suffix match. */
function importsComponent(file: string, spec: string, comp: string): boolean {
  const base = stripExt(comp);
  if (spec.startsWith('./') || spec.startsWith('../')) {
    const target = stripExt(posix.join(posix.dirname(file), spec));
    return target === base || target === `${base}/index`;
  }
  // shortcut: tsconfig paths are not read, so an alias other than @/ or ~/ is not matched; upgrade when a repo uses one.
  const x = spec.replace(/^(@\/|~\/)/, '');
  return base === x || base.endsWith(`/${x}`);
}

/** Each DESIGN.md component with the features whose (files:) code imports it (`usedBy`) and whose SPEC 元件: line names it (`plannedBy`). */
export function componentUsage(root: string): ComponentUse[] {
  const comps = componentsOf(root) ?? [];
  if (!comps.length) return [];
  const features = featureIndex(root);
  const tasks = loadTasks(root);
  const imports = new Map(features.map((f) => {
    const files = [...new Set(tasks.filter((t) => t.feature === f.slug).flatMap((t) => t.files).flatMap((s) => scopeFiles(root, s)))];
    return [f.slug, files.flatMap((file) => specsIn(root, file).map((spec) => ({ file, spec })))] as const;
  }));
  const planned = new Map(features.map((f) => {
    let spec = '';
    try { spec = readFileSync(join(root, FLOW_DIR, 'features', f.slug, 'SPEC.md'), 'utf8'); } catch { /* no SPEC: plans nothing */ }
    return [f.slug, specComponents(spec)] as const;
  }));
  return comps.map((c) => ({
    ...c,
    usedBy: features.filter((f) => (imports.get(f.slug) ?? []).some((i) => importsComponent(i.file, i.spec, c.path))).map((f) => f.slug),
    plannedBy: features.filter((f) => (planned.get(f.slug) ?? []).includes(c.name)).map((f) => f.slug),
  }));
}
