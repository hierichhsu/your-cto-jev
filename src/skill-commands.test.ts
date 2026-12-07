import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AGENT_FILES, FLOW_COMMAND_TEXT, FLOW_RULE, FLOW_SKILL_TEXT, RULES_BLOCK, SKILL_TEXT, rulesBlock } from './skill.js';

// Deliberate non-commands the texts may name. Each entry is `cto <word>` or `--flag` and needs a `// finding:` line.
const ALLOWED: string[] = [];

// Extraction rule. A mention is `cto` + one space + a word (lowercase `[a-z][a-z-]*`, or a `--option` such as `--hook`).
// It counts only inside a backtick code span or a line of a fenced code block, and only at command position: the start
// of the span, or right after `$`, `&&`, `||`, `;`, `|` or `(`. Prose outside code is skipped on purpose ("cto blocks",
// "cto's", "the cto flow"); so is `cto` in the middle of a UI line or a shell comment ("should cto use?",
// "# remove every cto hook"). Placeholders (`cto <id>`) and `cto-jev` have no lowercase word after the space.
// The flags of a mention are the `--name` tokens after the word on the same span line, up to the first shell separator
// (`&&`, `||`, `;`, `|`, `>`) or a shell comment (` #`), so `cto check --base main && git push --force` gives `--base`.

// Truth, read from src/index.ts as text. Subcommands: every `args[0] === '<name>'` arm (top level only; `models review`
// and the other second words are not checked). Flags: every quoted `--name` literal in index.ts, not attributed per
// command, so a flag that another command parses also passes. Hooks: `name === '<hook>'` literals plus the agent-stage
// regex in the `--hook` branch.
const indexSrc = readFileSync(join(import.meta.dirname, '..', 'src', 'index.ts'), 'utf8');
const SUBCOMMANDS = new Set([...indexSrc.matchAll(/args\[0\] === '([^']+)'/g)].map((m) => m[1]));
const FLAGS = new Set([...indexSrc.matchAll(/'(--[a-z][a-z-]*)'/g)].map((m) => m[1]));
const HOOK_LITERALS = new Set([...indexSrc.matchAll(/name === '([^']+)'/g)].map((m) => m[1]));
const hookRe = new RegExp(/const m = \/(.*)\/\.exec\(name\)/.exec(indexSrc)![1]);
const isHook = (name: string) => HOOK_LITERALS.has(name) || hookRe.test(name);

type Mention = { word: string; flags: string[]; hook?: string; from: string };

function codeSpans(text: string): string[] {
  const spans: string[] = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    if (fenced) { spans.push(line); continue; }
    for (const m of line.matchAll(/`([^`\n]+)`/g)) spans.push(m[1]);
  }
  return spans;
}

function mentions(text: string): Mention[] {
  const out: Mention[] = [];
  for (const span of codeSpans(text)) {
    for (const m of span.matchAll(/(?<![\w.-])cto ([a-z][a-z-]*|--[a-z][a-z-]*)/g)) {
      const before = span.slice(0, m.index).trimEnd();
      if (before !== '' && !/(?:&&|\|\||[;|(]|\$)$/.test(before)) continue;
      const seg = span.slice(m.index + m[0].length).split(/&&|\|\||[;|>]|\s#/)[0];
      const flags = [...seg.matchAll(/(?:^|\s)(--[a-z][a-z-]*)/g)].map((f) => f[1]);
      const hook = m[1] === '--hook' ? seg.trim().split(/\s+/)[0] : undefined;
      out.push({ word: m[1], flags, hook, from: span });
    }
  }
  return out;
}

// One string per unknown mention, naming the text it came from.
function unknownIn(label: string, text: string): string[] {
  const found: string[] = [];
  for (const m of mentions(text)) {
    if (!ALLOWED.includes(`cto ${m.word}`) && !SUBCOMMANDS.has(m.word))
      found.push(`${label}: unknown subcommand "cto ${m.word}" in \`${m.from}\``);
    if (m.hook && /^[a-z][\w-]*$/.test(m.hook) && !isHook(m.hook))
      found.push(`${label}: unknown hook "${m.hook}" in \`${m.from}\``);
    for (const f of m.flags)
      if (!ALLOWED.includes(f) && !FLAGS.has(f)) found.push(`${label}: unknown flag "${f}" after "cto ${m.word}" in \`${m.from}\``);
  }
  return found;
}

const TEXTS: [string, string][] = [
  ['SKILL_TEXT', SKILL_TEXT],
  ['FLOW_SKILL_TEXT', FLOW_SKILL_TEXT],
  ['FLOW_COMMAND_TEXT', FLOW_COMMAND_TEXT],
  ['RULES_BLOCK', RULES_BLOCK],
  ['rulesBlock(true)', rulesBlock(true)],
  ['FLOW_RULE', FLOW_RULE],
  ...Object.entries(AGENT_FILES).map(([name, text]): [string, string] => [`AGENT_FILES[${name}]`, text]),
  ['README.md', readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8')],
];

const allMentions = TEXTS.reduce((n, [, text]) => n + mentions(text).length, 0);
const realUnknown = TEXTS.flatMap(([label, text]) => unknownIn(label, text));

test('the extractor finds more than 10 cto mentions in the real texts, so the check below is not passing on nothing', () => {
  assert.ok(allMentions > 10, `only ${allMentions} mentions found`);
});

test('the extractor reports an unknown subcommand and an unknown flag in a fake text', () => {
  const found = unknownIn('fake', 'Run `cto foo --bar` now, and `cto brief` is fine.');
  assert.ok(found.some((f) => f.includes('unknown subcommand "cto foo"')), found.join('\n'));
  assert.ok(found.some((f) => f.includes('unknown flag "--bar"')), found.join('\n'));
  assert.ok(!found.some((f) => f.includes('"cto brief"')), 'a dispatched command is not reported');
});

// Strict: a deliberate exception goes into ALLOWED with a `// finding:` line, never into a todo (a todo never fails the run).
test('every cto subcommand, --flag and hook named in the skill files, rules block and README is dispatched by src/index.ts', () => {
  assert.equal(realUnknown.length, 0, `unknown mentions:\n${realUnknown.join('\n')}`);
});
