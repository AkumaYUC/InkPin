import type { NoteWindowState, PinNote } from './notesStore';

export type GroupEntry = { id: string; visible: boolean; window: NoteWindowState };
export const onDesktop = (n: PinNote) => n.lifecycle === 'active' && n.placement === 'desktop';
const member = (n: PinNote, tag: string) => n.tags?.some(t => t.toLowerCase() === tag.toLowerCase()) ?? false;

export function captureGroup(notes: PinNote[], tag: string, isVisible: (n: PinNote) => Promise<boolean>) {
  return Promise.all(notes.filter(n => onDesktop(n) && member(n, tag)).map(async n => ({
    id: n.id, visible: await isVisible(n), window: structuredClone(n.window)
  })));
}

export async function applyGroup(notes: PinNote[], tag: string, snapshot: GroupEntry[],
  apply: (n: PinNote, visible: boolean, layout?: NoteWindowState) => Promise<void>, label = (n: PinNote) => n.id) {
  const saved = new Map(snapshot.map(entry => [entry.id, entry]));
  const errors: string[] = [];
  const changes = notes.filter(onDesktop).map(note => {
    const belongs = member(note, tag);
    const entry = belongs ? saved.get(note.id) : undefined;
    return { note, visible: entry?.visible ?? belongs, layout: entry?.window };
  });
  // Free old edge slots before the destination windows restore their positions.
  for (const { note, visible, layout } of changes.sort((a, b) => Number(a.visible) - Number(b.visible))) {
    try { await apply(note, visible, layout); }
    catch (e) { errors.push(`「${label(note)}」${e instanceof Error ? e.message : String(e)}`); }
  }
  if (errors.length) throw new Error(`桌面组未完全切换，可重试：${errors.join('；')}`);
}
