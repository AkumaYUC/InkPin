import test from 'node:test';
import assert from 'node:assert/strict';
import { captureGroup, applyGroup } from '../src/lib/desktopGroups.ts';

const note = (id, tags, extra = {}) => ({ id, tags, lifecycle: 'active', placement: 'desktop', content: 'draft', window: { width: 400, height: 500 }, ...extra });
const notes = [note('a', ['Work']), note('b', ['work']), note('c', []), note('d', ['Work'], { lifecycle: 'archived' }), note('e', ['Work'], { placement: 'center' })];

test('saved group restores hidden members and original layout while respecting current membership', async () => {
  const snapshot = await captureGroup(notes, 'work', async n => n.id === 'a');
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), [
    { id: 'a', visible: true, window: { width: 400, height: 500 } },
    { id: 'b', visible: false, window: { width: 400, height: 500 } }
  ]);
  const changed = [...notes.map(n => ({ ...n, window: { width: 700, height: 800 } })), note('f', ['work'])];
  const states = new Map();
  await applyGroup(changed, 'WORK', snapshot, async (n, visible, layout) => states.set(n.id, [visible, layout?.width]));
  assert.deepEqual([...states], [['a', [true, 400]], ['b', [false, 400]], ['c', [false, undefined]], ['f', [true, undefined]]]);
});

test('failed hide is reported, other windows complete, and the same saved group can be retried', async () => {
  const seen = [];
  await assert.rejects(applyGroup(notes, 'other', [], async n => {
    if (n.id === 'b') throw Error('unsaved draft');
    seen.push(n.id);
  }), /b.*unsaved draft/);
  assert.deepEqual(seen, ['a', 'c']);
  await applyGroup(notes, 'other', [], async n => seen.push(n.id));
  assert.deepEqual(seen.slice(2), ['a', 'b', 'c']);
});

test('round trip restores independent layouts for one note shared by two groups', async () => {
  const shared = note('shared', ['home', 'work']);
  const home = note('home', ['home']);
  const work = note('work', ['work']);
  const desktop = [shared, home, work];
  const shown = new Set(['shared', 'home']);
  const visible = async n => shown.has(n.id);
  const apply = async (n, show, layout) => {
    if (layout) n.window = structuredClone(layout);
    if (show) shown.add(n.id); else shown.delete(n.id);
  };
  const homeLayout = await captureGroup(desktop, 'home', visible);
  await applyGroup(desktop, 'work', [], apply);
  shared.window.width = 800;
  const workLayout = await captureGroup(desktop, 'work', visible);
  await applyGroup(desktop, 'home', homeLayout, apply);
  assert.equal(shared.window.width, 400);
  assert.deepEqual([...shown].sort(), ['home', 'shared']);
  await applyGroup(desktop, 'work', workLayout, apply);
  assert.equal(shared.window.width, 800);
  assert.deepEqual([...shown].sort(), ['shared', 'work']);
});
