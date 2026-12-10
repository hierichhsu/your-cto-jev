import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { componentUsage, designDocPath, parseComponents, specComponents } from './components.js';

process.env.APPDATA = mkdtempSync(join(tmpdir(), 'cto-home-')); // never read the user's real keys and prefs
process.env.GIT_CONFIG_GLOBAL = join(mkdtempSync(join(tmpdir(), 'cto-gitconfig-')), 'gitconfig');
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
process.env.GIT_CONFIG_NOSYSTEM = '1';

const F = 'docs/cto_jev/features';
const DESIGN = '## 元件\n- `Button` `src/ui/Button.tsx` `http://localhost:6006/?path=/story/button` 主要按鈕\n- `Card` `src/ui/Card.tsx`\n';

const repo = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), 'cto-components-'));
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), body);
  }
  return root;
};

test('parseComponents: reads the ## 元件 entries with line, story and an optional backticked Storybook URL; other sections are not read', () => {
  const text = `# DESIGN\n\n## 色彩\n- \`Red\` \`src/nope.tsx\`\n\n${DESIGN}\n## 其他\n- \`Ghost\` \`src/ghost.tsx\`\n`;
  assert.deepEqual(parseComponents(text), [
    { name: 'Button', path: 'src/ui/Button.tsx', story: 'http://localhost:6006/?path=/story/button', line: 7 },
    { name: 'Card', path: 'src/ui/Card.tsx', story: null, line: 8 },
  ]);
  assert.deepEqual(parseComponents('# no section\n'), []);
});

test('designDocPath: the first DESIGN.md found in repo root, docs/, docs/cto_jev/ wins; none is undefined', () => {
  const root = repo({ 'docs/DESIGN.md': 'x', 'docs/cto_jev/DESIGN.md': 'y' });
  assert.equal(designDocPath(root), 'docs/DESIGN.md');
  writeFileSync(join(root, 'DESIGN.md'), 'z');
  assert.equal(designDocPath(root), 'DESIGN.md');
  assert.equal(designDocPath(repo({ 'README.md': '' })), undefined);
});

test('specComponents: the first 元件: line, names split on , or ，, nothing else', () => {
  assert.deepEqual(specComponents('## Interface\n元件: Button, Tabel\n元件: Card\n'), ['Button', 'Tabel']);
  assert.deepEqual(specComponents('元件: Button，Card ,  Table\n'), ['Button', 'Card', 'Table']);
  assert.deepEqual(specComponents('no line here\n'), []);
});

// An A feature whose (files:) is src/orders/ and whose only code file imports Button the way `line` says.
const usedByA = (line: string) => {
  const root = repo({
    'DESIGN.md': DESIGN,
    [`${F}/A/TASKS.md`]: '- [ ] A-1 List (files: src/orders/)\n',
    'src/orders/List.tsx': `${line}\n`,
  });
  return componentUsage(root).find((c) => c.name === 'Button')?.usedBy;
};

test('componentUsage: a named, default-less, re-exported, side-effect, require or dynamic import of the component counts; a sibling name does not', () => {
  assert.deepEqual(usedByA("import { Button } from '../ui/Button'"), ['A']);
  assert.deepEqual(usedByA('import { Button } from "../ui/Button"'), ['A'], 'double quotes');
  assert.deepEqual(usedByA('import { Button } from "@/ui/Button"'), ['A'], '@/ alias');
  assert.deepEqual(usedByA("import { Button } from '~/ui/Button'"), ['A'], '~/ alias');
  assert.deepEqual(usedByA("export { Button } from '../ui/Button'"), ['A'], 're-export');
  assert.deepEqual(usedByA("import '../ui/Button'"), ['A'], 'side-effect import');
  assert.deepEqual(usedByA("const B = require('../ui/Button')"), ['A'], 'require');
  assert.deepEqual(usedByA("const B = await import('../ui/Button')"), ['A'], 'dynamic import');
  assert.deepEqual(usedByA("import { Button } from '../ui/ButtonGroup'"), [], 'a sibling file name is not the component');
  assert.deepEqual(usedByA("import { Button } from '../ui/Button/index'"), ['A'], 'an index of the component folder form');
});

test('componentUsage: a file outside the (files:) scope does not count, and a file under a scope is found through the directory', () => {
  const root = repo({
    'DESIGN.md': DESIGN,
    [`${F}/A/TASKS.md`]: '- [ ] A-1 List (files: src/orders/)\n',
    'src/other/Page.tsx': "import { Button } from '../ui/Button'\n",
    'src/orders/deep/List.ts': "import { Button } from '../../ui/Button'\n",
  });
  assert.deepEqual(componentUsage(root).find((c) => c.name === 'Button')?.usedBy, ['A']);
});

test('componentUsage: plannedBy is the features whose SPEC 元件: line names the component; story is the DESIGN.md URL or null', () => {
  const root = repo({
    'DESIGN.md': DESIGN,
    [`${F}/B/SPEC.md`]: '## Interface\n元件: Button, Tabel\n',
    [`${F}/B/TASKS.md`]: '- [ ] B-1 Page (files: src/b/)\n',
  });
  const usage = componentUsage(root);
  const button = usage.find((c) => c.name === 'Button');
  assert.deepEqual(button?.plannedBy, ['B']);
  assert.deepEqual(button?.usedBy, []);
  assert.equal(button?.story, 'http://localhost:6006/?path=/story/button');
  assert.equal(usage.find((c) => c.name === 'Card')?.story, null);
  assert.deepEqual(usage.find((c) => c.name === 'Card')?.plannedBy, []);
});

test('componentUsage: no DESIGN.md or no ## 元件 gives no components', () => {
  assert.deepEqual(componentUsage(repo({ [`${F}/A/TASKS.md`]: '- [ ] A-1 x (files: src/a/)\n' })), []);
  assert.deepEqual(componentUsage(repo({ 'DESIGN.md': '# no section\n' })), []);
});
