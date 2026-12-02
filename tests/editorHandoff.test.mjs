import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileDesktopTakeover } from '../src/lib/editorHandoff.ts';

const current = Object.freeze({
  id: 'a', title: '原标题', content: '桌面正文', revision: 3, lifecycle: 'active', placement: 'desktop',
  window: Object.freeze({ width: 420, height: 560, collapsed: true }),
});
const nextWindow = Object.freeze({ width: 500, height: 640, collapsed: true });
const remoteWindow = Object.freeze({ width: 180, height: 40 });

test('a changed body refreshes the desktop editor while retaining its target geometry', () => {
  const fresh = Object.freeze({ ...current, content: '中心保存的正文', window: remoteWindow });
  const result = reconcileDesktopTakeover(current, fresh, nextWindow);
  assert.deepEqual(result.note, { ...fresh, window: nextWindow });
  assert.equal(result.contentChanged, true);
  assert.equal(result.updated, true);
});

for (const [label, patch] of [['title', { title: '新标题' }], ['revision', { revision: 4 }]]) {
  test('a changed ' + label + ' updates the note without remounting the body editor', () => {
    const fresh = Object.freeze({ ...current, ...patch, window: remoteWindow });
    const result = reconcileDesktopTakeover(current, fresh, nextWindow);
    assert.deepEqual(result.note, { ...fresh, window: nextWindow });
    assert.equal(result.contentChanged, false);
    assert.equal(result.updated, true);
  });
}

for (const [label, fresh] of [
  ['missing', undefined],
  ['archived', { ...current, lifecycle: 'archived' }],
  ['trashed', { ...current, lifecycle: 'trash' }],
  ['recalled', { ...current, placement: 'center' }],
]) {
  test('the desktop rejects takeover when the note is ' + label, () => {
    assert.throws(() => reconcileDesktopTakeover(current, fresh, nextWindow), {
      name: 'Error', message: '便签已不在桌面，无法展开编辑',
    });
  });
}

test('unchanged text and revision keep the local note and apply the requested window', () => {
  const fresh = Object.freeze({ ...current, window: remoteWindow, starredAt: 100 });
  const result = reconcileDesktopTakeover(current, fresh, nextWindow);
  assert.deepEqual(result, { note: { ...current, window: nextWindow }, contentChanged: false, updated: false });
});

test('an older revision with identical text cannot roll the desktop revision back', () => {
  const fresh = { ...current, revision: current.revision - 1, window: remoteWindow };
  const result = reconcileDesktopTakeover(current, fresh, nextWindow);
  assert.deepEqual(result, { note: { ...current, window: nextWindow }, contentChanged: false, updated: false });
});
