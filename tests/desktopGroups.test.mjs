import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { captureGroup, applyGroup, onDesktop } from '../src/lib/desktopGroups.ts';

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
  assert.deepEqual([...states], [['b', [false, 400]], ['c', [false, undefined]], ['a', [true, 400]], ['f', [true, undefined]]]);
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

test('group commands save overflowed members and explicitly hide them when leaving their group', async () => {
  const overflow = note('overflow', ['old']);
  const hidden = note('hidden', ['old']);
  const target = note('target', ['new']);
  const desktop = [target, overflow, hidden];
  const shown = new Set([overflow.id]);
  const storage = new Map();
  const applied = [];
  const modules = {
    'lucide-svelte': {},
    './library': { tagCounts: () => [{ tag: 'old' }, { tag: 'new' }] },
    './notesStore': { loadNotes: async () => ({ notes: Object.fromEntries(desktop.map(n => [n.id, n])) }) },
    './desktopGroups': { captureGroup, applyGroup, onDesktop },
    './noteAppearance': { displayTitle: () => '' },
    './noteWindows': {
      findNoteWindow: async id => id === 'hidden' ? null : { label: id, isVisible: async () => false },
      openNoteWindow: async (n, options) => applied.push([n.id, options.visible, options.layout.width]),
    },
    './windowVisibility': {
      shownDesktopNotes: async () => new Set(shown),
      requestWindowVisibility: async (id, visible, layout) => {
        applied.push([id, visible, layout?.width]);
        if (visible) shown.add(id); else shown.delete(id);
      },
    },
  };
  const exports = {};
  runInNewContext(ts.transpileModule(readFileSync('src/lib/desktopGroupCommands.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, require: name => modules[name], localStorage: {
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
  } });
  const commands = exports.desktopGroupCommands(desktop, action => action());
  const run = id => commands.find(c => c.id === 'desktop-group-' + id).run();
  await run('save:old');
  assert.deepEqual(JSON.parse([...storage.values()][0]).map(n => [n.id, n.visible]), [['overflow', true], ['hidden', false]]);
  await run('switch:new');
  assert.deepEqual(applied.splice(0), [['overflow', false, undefined], ['target', true, undefined]]);
  await run('switch:old');
  assert.deepEqual(applied, [['target', false, undefined], ['hidden', false, 400], ['overflow', true, 400]]);
});
