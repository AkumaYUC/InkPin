import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const flush = () => new Promise(setImmediate);
const bounds = { x: 10, y: 20, width: 400, height: 500, scaleFactor: 1 };

// Deliver events to a simulated window. The test decides when its work completes.
function setup(t, ids, { findWindow = async id => ({ label: 'note-' + id }), openWindow } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  const listeners = new Set();
  const delivered = [];
  const notes = Object.fromEntries(ids.map(id => [id, { id, lifecycle: 'active', placement: 'desktop', window: {} }]));
  const events = {
    async listen(event, handler, options) {
      const listener = { event, handler, target: options?.target };
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async emitTo(target, event, payload) {
      delivered.push({ target, event, payload });
      for (const l of listeners) if (l.target === target && l.event === event) l.handler({ payload });
    },
    async emit(event, payload) {
      for (const l of listeners) if (l.event === event) l.handler({ payload });
    },
  };
  const modules = {
    '@tauri-apps/api/core': {}, '@tauri-apps/api/event': events,
    './notesStore': { loadNotes: async () => ({ notes }) },
    './noteWindows': { findNoteWindow: findWindow, openNoteWindow: openWindow ?? (async () => {}) },
    './windowVisibility': {},
    './windowGeometry': { arrangeDesktopBounds: targets => new Map(targets.map(n => [n.id, bounds])) },
  };
  function load(name, label = 'main') {
    const exports = {};
    const source = readFileSync('src/lib/' + name + '.ts', 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    runInNewContext(outputText, {
      exports, Error, Date, crypto: globalThis.crypto, setTimeout, clearTimeout,
      require(path) {
        if (path === './windowCommand') return load('windowCommand', label);
        if (path === '@tauri-apps/api/window') return { getCurrentWindow: () => ({ label }) };
        if (path in modules) return modules[path];
        throw new Error('Unexpected import: ' + path);
      },
    });
    return exports;
  }
  const commands = load('desktopNoteCommands');
  function complete(request, event, message) {
    return events.emit(event, { requestId: request.payload.requestId, success: !message, message });
  }
  return { delivered, complete, receiver: label => load('windowCommand', label), dock: commands.dockAllDesktopNotes, arrange: () => commands.arrangeDesktopNotes(async () => [{}]) };
}

test('a delivered arrangement with no acknowledgement times out', async t => {
  const { arrange, delivered } = setup(t, ['a']);
  const result = arrange();
  await flush();
  assert.equal(delivered[0].target, 'note-a');
  t.mock.timers.tick(6000);
  assert.match(await result, /^排列失败：.*超时/);
});

test('the target can reject docking with the actual save error', async t => {
  const { dock, receiver } = setup(t, ['a']);
  const stop = await receiver('note-a').listenWindowCommand('dock-note-request', 'dock-note-complete', async () => {
    throw new Error('草稿保存失败');
  });
  assert.equal(await dock(), '收纳失败：草稿保存失败');
  stop();
});

for (const [action, request, ack, partial, success] of [
  ['dock', 'dock-note-request', 'dock-note-complete', '已将 1/2 张桌面便签收纳到侧边，1 张失败', '已将 2 张桌面便签收纳到侧边'],
  ['arrange', 'arrange-note-request', 'arrange-note-complete', '已整齐排列 1/2 张桌面便签，1 张失败', '已整齐排列 2 张桌面便签'],
]) {
  test(action + ' continues after a rejected first window and counts confirmed successes', async t => {
    const app = setup(t, ['a', 'b']);
    const result = app[action]();
    await flush();
    assert.equal(app.delivered[0].event, request);
    app.complete(app.delivered[0], ack, '请先完成输入法选字');
    await flush();
    assert.equal(app.delivered[1].target, 'note-b');
    app.complete(app.delivered[1], ack);
    assert.equal(await result, partial + '：请先完成输入法选字');
  });

  test(action + ' waits for each window to finish and needs no delay between slots', async t => {
    const app = setup(t, ['a', 'b']);
    let status;
    const result = app[action]().then(value => { status = value; });
    await flush();
    assert.deepEqual(app.delivered.map(item => item.target), ['note-a']);
    const first = app.delivered[0];
    assert.equal(first.event, request);
    assert.equal(first.payload.id, 'a');
    if (action === 'dock') assert.equal(first.payload.side, 'right');
    else assert.deepEqual(first.payload.bounds, bounds);
    app.complete(first, ack);
    await flush(); // No clock advance between the first acknowledgement and second request.
    assert.deepEqual(app.delivered.map(item => item.target), ['note-a', 'note-b']);
    assert.equal(status, undefined);
    app.complete(app.delivered[1], ack);
    await result;
    assert.equal(status, success);
  });
}

test('missing windows and failures to open are counted and the batch continues', async t => {
  const app = setup(t, ['missing', 'broken', 'last'], {
    findWindow: async id => id === 'last' ? { label: 'note-last' } : null,
    openWindow: async note => { if (note.id === 'broken') throw new Error('无法创建窗口'); },
  });
  const result = app.arrange();
  await flush();
  assert.equal(app.delivered[0]?.target, 'note-last');
  app.complete(app.delivered[0], 'arrange-note-complete');
  assert.match(await result, /^已整齐排列 1\/3 张桌面便签，2 张失败：.*窗口/);
});
