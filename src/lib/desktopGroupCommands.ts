import { Hash } from 'lucide-svelte';
import { tagCounts } from './library';
import { loadNotes, type PinNote } from './notesStore';
import { findNoteWindow, openNoteWindow } from './noteWindows';
import { requestWindowVisibility } from './windowVisibility';
import { applyGroup, captureGroup, onDesktop, type GroupEntry } from './desktopGroups';
import { displayTitle } from './noteAppearance';

async function groupAction(tag: string, save: boolean) {
  const key = `inkpin:desktop-group:v1:${tag.toLowerCase()}`;
  const notes = Object.values((await loadNotes()).notes);
  if (save) {
    const snapshot = await captureGroup(notes, tag, async n => Boolean(await (await findNoteWindow(n.id))?.isVisible()));
    localStorage.setItem(key, JSON.stringify(snapshot));
    return `已保存桌面组 #${tag} 的可见性和布局`;
  }
  const snapshot: GroupEntry[] = JSON.parse(localStorage.getItem(key) ?? '[]');
  await applyGroup(notes, tag, snapshot, async (note, visible, layout) => {
    let win = await findNoteWindow(note.id);
    if (!win) {
      if (!visible) return;
      // The window owns the editor handoff when a saved layout changes mode.
      await openNoteWindow(note, { focus: false });
      if (!layout) return;
      win = await findNoteWindow(note.id);
      if (!win) throw new Error('窗口已关闭，请重试');
    }
    if (layout || await win.isVisible() !== visible) {
      await requestWindowVisibility(win.label, visible, layout);
    }
  }, n => displayTitle(n.title, n.content));
  return `已切换到桌面组 #${tag}`;
}

export function desktopGroupCommands(notes: PinNote[], run: (action: () => Promise<string>) => void) {
  return tagCounts(notes.filter(onDesktop)).flatMap(({ tag }) => [false, true].map(save => ({
    id: `desktop-group-${save ? 'save' : 'switch'}:${tag}`, icon: Hash,
    label: `${save ? '保存桌面组布局' : '切换桌面组'} #${tag}`, keywords: 'desktop group layout',
    run: () => run(() => groupAction(tag, save))
  })));
}
