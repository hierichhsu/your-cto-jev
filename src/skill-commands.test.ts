import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AGENT_FILES, FLOW_COMMAND_TEXT, FLOW_RULE, FLOW_SKILL_TEXT, RULES_BLOCK, SKILL_TEXT, rulesBlock } from './skill.js';

// Deliberate non-commands the texts may name. Each entry is `cto <word>` or `--flag` and needs a `// finding:` line.
const ALLOWED: string[] = [];

// Extraction rule. A mention is `cto` + one space + a word (lowercase `[a-z][a-z-]*`, or a `--option` such as `--hook`).
// Markdown texts: it counts only inside a backtick code span or a line of a fenced code block, and only at command
// position: the start of the span, or right after `$`, `&&`, `||`, `;`, `|` or `(`. Prose outside code is skipped on
// purpose ("cto blocks", "cto's", "the cto flow"); so is `cto` in the middle of a UI line or a shell comment.
// i18n messages (src/i18n.ts) have no backticks, so they count at command position too: after a separator, a quote,
// a colon, or the verb run / 跑 / 執行. Prose there ("cto is protecting this repo") is skipped the same way.
// Placeholders (`cto <id>`) and `cto-jev` have no lowercase word after the space.
// The flags of a mention are the `--name` tokens after the word, up to the first shell separator
// (`&&`, `||`, `;`, `|`, `>`) or a shell comment (` #`). A bracketed `[--keep]` counts: the name must not follow a word or `-`.

// Truth, read from src/index.ts as text. Each top-level arm (`if (args[0] ...`, `} else if (args[0] ...`) is one segment:
// its header words are the subcommands it serves, and every quoted `--name` literal in its body is a flag that arm
// parses. So a flag another command parses does not pass here (`cto red --refresh`).
const indexSrc = readFileSync(join(import.meta.dirname, '..', 'src', 'index.ts'), 'utf8');
const SUBCOMMANDS = new Set([...indexSrc.matchAll(/args\[0\] === '([^']+)'/g)].map((m) => m[1]));
const ARM_FLAGS = new Map<string, Set<string>>();
for (const arm of indexSrc.split(/\n(?=if \(|\} else)/)) {
  const words = [...arm.split('\n')[0].matchAll(/args\[0\] === '([^']+)'/g)].map((m) => m[1]);
  const flags = [...arm.matchAll(/'(--[a-z][a-z-]*)'/g)].map((m) => m[1]);
  for (const w of words) ARM_FLAGS.set(w, new Set([...(ARM_FLAGS.get(w) ?? []), ...flags]));
}
const HOOK_LITERALS = new Set([...indexSrc.matchAll(/name === '([^']+)'/g)].map((m) => m[1]));
const hookRe = new RegExp(/const m = \/(.*)\/\.exec\(name\)/.exec(indexSrc)![1]);
const isHook = (name: string) => HOOK_LITERALS.has(name) || hookRe.test(name);

// Truth for `cto models <word>`: the `what === '<word>'` tests inside modelsCommand in src/setup.ts.
const setupSrc = readFileSync(join(import.meta.dirname, '..', 'src', 'setup.ts'), 'utf8');
const MODEL_WORDS = new Set([...(/export function modelsCommand[\s\S]*?\n\}\n/.exec(setupSrc)?.[0] ?? '').matchAll(/what === '([^']+)'/g)].map((m) => m[1]));

type Scan = 'markdown' | 'message';
type Mention = { word: string; second?: string; flags: string[]; hook?: string; from: string };

const MARKDOWN_BEFORE = /(?:&&|\|\||[;|(]|\$)$/;
const MESSAGE_BEFORE = /(?:&&|\|\||[|(\$]|(?:\brun|\bRun|跑|執行)\s*`?)$/;
// A colon or an opening quote right before the mention: it counts only when the rest reads as a command
// (`Usage: cto chek`, `'cto chek'`), so `'cto will check your repo'` stays prose.
const MESSAGE_LEAD = /[:'"“「]$/;
// A task id argument (`P-1`) reads as a command too; a plain word or a number (`cto will check`, `cto found 3 issues`) stays prose.
const COMMAND_REST = /^\s*(?:$|[;'"`,.:)\]]|\[|--|<|[A-Z]+-\d)/;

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

function mentions(text: string, scan: Scan = 'markdown'): Mention[] {
  const out: Mention[] = [];
  const spans = scan === 'message' ? text.split(/\r?\n/) : codeSpans(text);
  const commandBefore = scan === 'message' ? MESSAGE_BEFORE : MARKDOWN_BEFORE;
  for (const span of spans) {
    for (const m of span.matchAll(/(?<![\w.-])cto ([a-z][a-z-]*|--[a-z][a-z-]*)/g)) {
      const before = span.slice(0, m.index).trimEnd();
      // A message that is only a command name (`'cto setup'`, a UI title) counts; a quote before prose does not.
      const titleOnly = scan === 'message' && /['"]$/.test(before) && /^['"]/.test(span.slice(m.index + m[0].length));
      // In a message a real subcommand counts anywhere, so a usage line or a prose-led command is still checked.
      const knownInMessage = scan === 'message' && SUBCOMMANDS.has(m[1]);
      const rest = span.slice(m.index + m[0].length);
      const leadCommand = scan === 'message' && MESSAGE_LEAD.test(before) && COMMAND_REST.test(rest);
      if (before !== '' && !titleOnly && !knownInMessage && !leadCommand && !commandBefore.test(before)) continue;
      const seg = rest.split(/&&|\|\||[;|>]|\s#/)[0];
      const flags = [...seg.matchAll(/(?<![\w-])(--[a-z][a-z-]*)/g)].map((f) => f[1]);
      const first = seg.trim().split(/\s+/)[0];
      const hook = m[1] === '--hook' ? first : undefined;
      const second = m[1] === 'models' ? first : undefined;
      const from = scan === 'message' ? span.slice(m.index).trim() : span;
      out.push({ word: m[1], second, flags, hook, from });
    }
  }
  return out;
}

// One string per unknown mention, naming the text it came from.
function unknownIn(label: string, text: string, scan: Scan = 'markdown'): string[] {
  const found: string[] = [];
  for (const m of mentions(text, scan)) {
    if (!ALLOWED.includes(`cto ${m.word}`) && !SUBCOMMANDS.has(m.word))
      found.push(`${label}: unknown subcommand "cto ${m.word}" in \`${m.from}\``);
    if (m.second && /^[a-z][\w-]*$/.test(m.second) && !MODEL_WORDS.has(m.second))
      found.push(`${label}: unknown models argument "${m.second}" in \`${m.from}\``);
    if (m.hook && /^[a-z][\w-]*$/.test(m.hook) && !isHook(m.hook))
      found.push(`${label}: unknown hook "${m.hook}" in \`${m.from}\``);
    const armFlags = ARM_FLAGS.get(m.word) ?? new Set<string>();
    for (const f of m.flags)
      if (!ALLOWED.includes(f) && !armFlags.has(f)) found.push(`${label}: unknown flag "${f}" after "cto ${m.word}" in \`${m.from}\``);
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
// The i18n dictionary is not exported, so its messages are read from the source file.
const MESSAGE_TEXTS: [string, string][] = [
  ['src/i18n.ts messages', readFileSync(join(import.meta.dirname, '..', 'src', 'i18n.ts'), 'utf8')],
];

const allMentions = TEXTS.reduce((n, [, text]) => n + mentions(text).length, 0)
  + MESSAGE_TEXTS.reduce((n, [, text]) => n + mentions(text, 'message').length, 0);
const realUnknown = [
  ...TEXTS.flatMap(([label, text]) => unknownIn(label, text)),
  ...MESSAGE_TEXTS.flatMap(([label, text]) => unknownIn(label, text, 'message')),
];

test('the extractor finds more than 10 cto mentions in the real texts, so the check below is not passing on nothing', () => {
  assert.ok(allMentions > 10, `only ${allMentions} mentions found`);
  assert.ok(ARM_FLAGS.get('red')?.has('--keep') && ARM_FLAGS.get('setup')?.has('--refresh'), 'index.ts arms were not read');
  assert.ok(MODEL_WORDS.has('review') && MODEL_WORDS.has('main'), `models words not read: ${[...MODEL_WORDS].join(', ')}`);
});

test('the extractor reports an unknown subcommand and an unknown flag in a fake text', () => {
  const found = unknownIn('fake', 'Run `cto foo --bar` now, and `cto brief` is fine.');
  assert.ok(found.some((f) => f.includes('unknown subcommand "cto foo"')), found.join('\n'));
  assert.ok(found.some((f) => f.includes('unknown flag "--bar"')), found.join('\n'));
  assert.ok(!found.some((f) => f.includes('"cto brief"')), 'a dispatched command is not reported');
});

test('the extractor checks a fenced code line, an unknown hook and a second word of cto models', () => {
  const found = unknownIn('fake', '```\ncto foo\ncto --hook nosuch\ncto models nope\n```');
  assert.ok(found.some((f) => f.includes('unknown subcommand "cto foo"')), found.join('\n'));
  assert.ok(found.some((f) => f.includes('unknown hook "nosuch"')), found.join('\n'));
  assert.ok(found.some((f) => f.includes('unknown models argument "nope"')), found.join('\n'));
  assert.deepEqual(unknownIn('fake', '`cto --hook claude-pre` and `cto models main sonnet`'), []);
});

test('the extractor reads a bracketed flag, cuts a shell comment, and checks flags per subcommand', () => {
  assert.ok(unknownIn('fake', '`cto check [--keep]`').some((f) => f.includes('unknown flag "--keep" after "cto check"')));
  assert.deepEqual(unknownIn('fake', '`cto check --base main # --bogus`'), []);
  assert.deepEqual(unknownIn('fake', '`cto check # --bogus`'), []);
  assert.ok(unknownIn('fake', '`cto red --refresh`').some((f) => f.includes('unknown flag "--refresh" after "cto red"')));
  assert.deepEqual(unknownIn('fake', '`cto setup --refresh`'), []);
});

test('the extractor checks i18n messages that name a cto command, and skips prose in them', () => {
  const found = unknownIn('msg', "  x: () => '執行 cto nosuch',\n  y: () => '[cto] cto is protecting this repo',", 'message');
  assert.ok(found.some((f) => f.includes('unknown subcommand "cto nosuch"')), found.join('\n'));
  assert.ok(!found.some((f) => f.includes('"cto is"')), 'prose in a message is not a command');
  const usage = unknownIn('msg', "  u: () => 'Usage: cto red --refresh',", 'message');
  assert.ok(usage.some((f) => f.includes('unknown flag "--refresh" after "cto red"')), usage.join('\n'));
});

test('a cto mention after a colon or a quote is checked when it reads as a command, and prose there is skipped', () => {
  const usage = unknownIn('msg', "  u: () => 'Usage: cto chek',", 'message');
  assert.ok(usage.some((f) => f.includes('unknown subcommand "cto chek"')), usage.join('\n'));
  const quoted = unknownIn('msg', "  q: () => 'cto chek',", 'message');
  assert.ok(quoted.some((f) => f.includes('unknown subcommand "cto chek"')), quoted.join('\n'));
  assert.deepEqual(unknownIn('msg', "  p: () => 'cto will check your repo',", 'message'), []);
  assert.deepEqual(unknownIn('msg', "  n: () => 'Note: cto will check',", 'message'), []);
});

test('a cto mention followed by an id argument (P-1) after a colon or a quote is checked as a command', () => {
  const usage = unknownIn('msg', "  u: () => 'Usage: cto chek P-1',", 'message');
  assert.ok(usage.some((f) => f.includes('unknown subcommand "cto chek"')), usage.join('\n'));
  const quoted = unknownIn('msg', "  q: () => 'cto chek P-1',", 'message');
  assert.ok(quoted.some((f) => f.includes('unknown subcommand "cto chek"')), quoted.join('\n'));
  assert.deepEqual(unknownIn('msg', "  n: () => 'cto found 3 issues',", 'message'), [], 'a number after a word is prose');
});

// Strict: a deliberate exception goes into ALLOWED with a `// finding:` line, never into a todo (a todo never fails the run).
test('every cto subcommand, --flag, hook and models word named in the skill files, rules block, README and i18n messages is dispatched by src/index.ts', () => {
  assert.equal(realUnknown.length, 0, `unknown mentions:\n${realUnknown.join('\n')}`);
});
