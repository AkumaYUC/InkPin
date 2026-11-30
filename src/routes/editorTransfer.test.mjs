import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const code = ts.transpileModule(readFileSync(new URL('./editorTransfer.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

for (const destination of ['center', 'desktop']) {
  for (const [source, backward, caret, title] of [[true,false,true,false], [true,true,false,false], [false,false,true,false], [false,true,false,false], [true,false,false,true]]) {
    test(`IME handoff to ${destination}, ${source ? 'source' : 'rich'}, ${title ? 'title' : caret ? 'caret' : 'selection'}`, async () => {
      const store = new Map();
      const localStorage = { setItem: store.set.bind(store), getItem: store.get.bind(store), removeItem: store.delete.bind(store) };
      const area = { selectionStart: 4, selectionEnd: caret ? 4 : 8, selectionDirection: backward ? 'backward' : 'forward', scrollTop: 137 };
      const titleField = { selectionStart: 1, selectionEnd: 2, selectionDirection: 'forward' };
      const editing = title ? titleField : {};
      editing.contains = n => n === editing;
      const document = { querySelector: s => s.startsWith('input') ? titleField : source ? area : null,
        activeElement: editing, getSelection: () => ({ rangeCount: 1, isCollapsed: caret,
          anchorNode: 'text', anchorOffset: 8, getRangeAt: () => ({endContainer: 'text', endOffset: 8}) }) };
      const api = {};
      runInNewContext(code, { exports: api, localStorage, document, setTimeout, clearTimeout });
      const ime = api.compositionGuard();
      function transfer() {
        ime.assertReady();
        api.sendBookmark('a', destination, api.captureBookmark({from: 4, to: caret ? 4 : 8, scroll: 137}));
      }
      ime.start({ target: editing });
      assert.throws(transfer, /选字/);
      ime.end();
      assert.throws(transfer, /选字/);
      assert.equal(store.size, 0);
      await new Promise(resolve => setTimeout(resolve, 0));
      transfer();
      assert.equal(api.receiveBookmark('b', destination), undefined);
      const mark = api.receiveBookmark('a', destination);
      assert.equal(api.receiveBookmark('a', destination), undefined);
      let selection, focus;
      const target = { focus: () => { focus = 'body'; }, setSelectionRange: (...args) => { selection = args; } };
      titleField.focus = () => { focus = 'title'; };
      titleField.setSelectionRange = (start, end) => assert.deepEqual([start, end], [1, 2]);
      document.activeElement = null;
      const node = {closest: () => null, querySelector: s => s.startsWith('textarea') && !source ? null : target};
      let consumed = 0;
      api.restoreBookmark(node, { mark, done: () => consumed++ });
      assert.equal(consumed, 1);
      assert.equal(focus, title ? 'title' : 'body');
      assert.equal(target.scrollTop, 137);
      if (source) assert.deepEqual(selection, [4, caret ? 4 : 8, backward ? 'backward' : 'forward']);
      else {
        const pos = api.richPosition(mark);
        assert.deepEqual([pos.from, pos.to], backward ? [8, 4] : [4, 4]);
      }
    });
  }
}

test('IME guard releases a composition whose field lost focus or was remounted', () => {
  const field = { contains: n => n === field };
  const document = { activeElement: field, body: { contains: () => true } };
  const api = {};
  runInNewContext(code, { exports: api, document, setTimeout, clearTimeout });
  const ime = api.compositionGuard();
  ime.start({ target: field });
  assert.throws(() => ime.assertReady(), /选字/);
  document.activeElement = document.body;
  ime.assertReady();
  document.activeElement = { contains: () => false };
  ime.assertReady();
  // Focus returning to the same field (window blur and back) still protects the composition.
  document.activeElement = field;
  assert.throws(() => ime.assertReady(), /选字/);
});

test('a handoff into a window that is shown later focuses the editor once the window is focused', async () => {
  const listeners = [];
  const button = { matches: () => false };
  const rich = { matches: () => true, focus: () => { document.activeElement = rich; } };
  const document = { body: {}, activeElement: null, hasFocus: () => false, querySelector: () => null };
  const api = {};
  runInNewContext(code, { exports: api, document, setTimeout, clearTimeout,
    addEventListener: (type, fn) => listeners.push([type, fn]) });
  const node = { closest: () => null, querySelector: s => s === '.ProseMirror' || s === '.editor-actions' ? rich : null };
  api.restoreBookmark(node, { mark: { source: false, from: 3, to: 3, scroll: 0, backward: false, focus: true } });
  assert.equal(document.activeElement, rich);
  // The webview hands initial keyboard focus to its first control when the window becomes key.
  document.activeElement = button;
  document.hasFocus = () => true;
  for (const [type, fn] of listeners) if (type === 'focus') fn();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(document.activeElement, rich);
});
