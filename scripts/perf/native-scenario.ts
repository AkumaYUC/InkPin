// Copied into the disposable build only. Invoked by the center's existing perf hook.
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { loadNotes } from './notesStore';
import { openQuickCapture, QUICK_LABEL } from './quickWindow';
import { perfMark } from './perf';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(test: () => boolean, what: string) {
  const end = Date.now() + 30000;
  while (!test()) { if (Date.now() > end) throw Error(what); await sleep(10); }
}
const win = getCurrentWindow();
const id = new URLSearchParams(location.search).get('noteId');
if (id) {
  void listen<number>('bench-edit', async ({payload: round}) => {
    try {
      const host = document.querySelector<HTMLElement>('.ProseMirror[contenteditable=true]');
      if (!host) throw Error(`editor missing ${id}`);
      host.focus(); const sel = getSelection(); sel?.selectAllChildren(host); sel?.collapseToEnd();
      const marker = ` BENCH-${id}-${round}`;
      // Exercise individual input events without measuring background WebKit timer cadence.
      for (const ch of marker) {
        if (!document.execCommand('insertText', false, ch)) throw Error(`insert rejected ${id}`);
      }
      if (!host.textContent?.includes(marker)) throw Error(`input lost ${id}`);
      await perfMark(`typed:${round}:${id}`);
      await emit('bench-typed', { round, id });
    } catch (e) { await perfMark(`error:${e}`); }
  });
}

export async function runScenario(hooks: {select: (id:string) => Promise<void>}) {
  try {
    const notes = Object.values((await loadNotes()).notes);
    const center = notes.filter(n => n.placement === 'center').slice(0,2);
    await win.setFocus();
    await openQuickCapture();
    const quick = (await WebviewWindow.getByLabel(QUICK_LABEL))!;
    await quick.hide();
    const measure = async (key:string, fn:()=>Promise<void>) => {
      const t = performance.now(); await fn(); await perfMark(`ms:${key}:${Math.round(performance.now()-t)}`);
    };
    for (let i=0;i<5;i++) {
      await measure('quick', async () => { await openQuickCapture(); if (!await quick.isVisible()) throw Error('quick hidden'); });
      await quick.hide(); await win.setFocus();
      const n = center[i%2];
      await measure('switch', async () => {
        await hooks.select(n.id);
        await until(() => !!document.querySelector('.work .ProseMirror')?.textContent?.includes(n.id), `switch ${n.id}`);
      });
      const search = document.querySelector<HTMLInputElement>('input[placeholder="搜索便签"]')!;
      const query = (v:string) => { search.value=v; search.dispatchEvent(new Event('input',{bubbles:true})); };
      await measure('search', async () => {
        query(n.id); await until(() => document.querySelectorAll('.list .note-row').length===1 && !!document.querySelector(`.list [data-sort-id="${n.id}"]`), 'search');
      });
      query(''); await until(() => document.querySelectorAll('.list .note-row').length>1, 'clear search');
    }
    await perfMark('ready'); await sleep(2000);
    const desktop = notes.filter(n => n.placement === 'desktop').map(n => n.id);
    const typed = new Set<string>();
    const unlisten = await listen<{round:number,id:string}>('bench-typed', ({payload}) => {
      typed.add(`${payload.round}:${payload.id}`);
    });
    try {
      for (let round=1;round<=2;round++) {
        await perfMark(`input:${round}`); await emit('bench-edit',round);
        await until(() => desktop.every(id => typed.has(`${round}:${id}`)), `wave ${round} input timeout`);
        // External verifier checks every persisted marker. Separate the debounce windows.
        await sleep(4500);
      }
    } finally { unlisten(); }
    await perfMark('idle'); await sleep(4000); await perfMark('done');
  } catch(e) { await perfMark(`error:${e}`); }
}
