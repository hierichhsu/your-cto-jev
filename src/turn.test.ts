import assert from 'node:assert/strict';
import { test } from 'node:test';
import { droppedUnreported, isDropped } from './turn.js';
import type { Ticked } from './types.js';

const ticked = (text: string): Ticked => ({ file: 'docs/cto_jev/features/a/TASKS.md', text, children: [] });

test('isDropped: a marker quoted in inline code is text, so the stop hook and cto docs judge a ticked task the same way', () => {
  const quoted = ticked('A-1 quotes `(dropped: no)` in its text');
  assert.equal(isDropped(quoted), false, 'the quoted marker is not a drop');
  assert.deepEqual(droppedUnreported([quoted], 'Done.'), [], 'so the stop hook asks for no report');
  const real = ticked('A-1 retired (dropped: not needed)');
  assert.equal(isDropped(real), true, 'a marker outside code is a drop');
  assert.equal(droppedUnreported([real], 'Done.').length, 1, 'and an unreported drop is still caught');
});
