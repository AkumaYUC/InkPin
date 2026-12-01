import { invoke } from '@tauri-apps/api/core';
import { emitTo } from '@tauri-apps/api/event';
import { loadNotes } from './notesStore';
import { findNoteWindow, openNoteWindow } from './noteWindows';
import { requestWindowVisibility, shownDesktopNotes } from './windowVisibility';
import { arrangeDesktopBounds, type Display } from './windowGeometry';

// Center-window commands that act on desktop note windows. Each returns the status to show.
const errorText = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/^Error:\s*/, '');

async function desktopNotes() {
  return Object.values((await loadNotes()).notes).filter(n => n.lifecycle === 'active' && n.placement === 'desktop');
}

async function ensureWindow(note: Parameters<typeof openNoteWindow>[0]) {
  const win = await findNoteWindow(note.id);
  if (win) return win;
  await openNoteWindow(note);
  return findNoteWindow(note.id);
}

export async function dockAllDesktopNotes() {
  const all = await desktopNotes();
  if (!all.length) return '当前没有桌面便签';
  const pending = all.filter(n => !(n.window?.collapsed && n.window?.edge));
  if (!pending.length) return '所有桌面便签都已收纳在侧边';
  for (const note of pending) {
    const win = await ensureWindow(note);
    if (win) {
      await emitTo(win.label, 'dock-note-requested', { id: note.id, side: note.window.edge?.side ?? 'right' });
      await new Promise(r => setTimeout(r, 90));
    }
  }
  return `已将 ${pending.length} 张桌面便签收纳到侧边`;
}

export async function arrangeDesktopNotes(displays: () => Promise<Display[]>) {
  const all = (await desktopNotes()).sort((a, b) => (b.lastFocusedAt ?? 0) - (a.lastFocusedAt ?? 0));
  if (!all.length) return '当前没有桌面便签';
  const expanded = all.filter(n => !n.window?.collapsed);
  const targets = expanded.length ? expanded : all;
  const display = (await displays())[0];
  if (!display) return '无法读取显示器工作区';
  const plan = arrangeDesktopBounds(targets, display);
  for (const target of targets) {
    const bounds = plan.get(target.id);
    if (!bounds) continue;
    const win = await ensureWindow(target);
    if (win) await emitTo(win.label, 'arrange-note-requested', { id: target.id, bounds });
  }
  return `已整齐排列 ${targets.length} 张桌面便签`;
}

let visibility = Promise.resolve();
/** Hide every shown desktop note, or show them all when none is visible. Calls run in order. */
export function toggleDesktopNotes(onError: (message: string) => void) {
  visibility = visibility.then(async () => {
    const all = await desktopNotes();
    const shown = await shownDesktopNotes();
    const participating = all.filter(n => shown.has(n.id));
    if (participating.length) await Promise.all(participating.map(async n => {
      const win = await findNoteWindow(n.id);
      if (win) await requestWindowVisibility(win.label, false);
    }));
    else for (const note of all) await openNoteWindow(note);
  }).catch(e => onError(String(e)));
  return visibility;
}

export async function exitGhost(id: string) {
  try { await invoke('exit_note_ghost', { id }); return '已恢复桌面便签交互'; }
  catch (e) { return `恢复失败：${errorText(e)}`; }
}

export async function clearAllGhosts() {
  try { await invoke('clear_all_ghost'); return '已退出全部穿透参考模式'; }
  catch (e) { return `恢复失败：${errorText(e)}`; }
}
