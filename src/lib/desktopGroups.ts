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
  for (const note of notes.filter(onDesktop)) {
    const belongs = member(note, tag);
    const entry = belongs ? saved.get(note.id) : undefined;
    try { await apply(note, entry?.visible ?? belongs, entry?.window); }
    catch (e) { errors.push(`「${label(note)}」${e instanceof Error ? e.message : String(e)}`); }
  }
  if (errors.length) throw new Error(`桌面组未完全切换，可重试：${errors.join('；')}`);
}
