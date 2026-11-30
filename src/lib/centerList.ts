import type { PinNote } from './notesStore';
import { displayTitle } from './noteAppearance';
import { plainExcerpt } from './excerpt';
import { checklistProgress } from './checklist';
import { matchSnippet, passesQuickFilters, type QuickFilters } from './library';

function summarize(note: PinNote) {
  const title = displayTitle(note.title, note.content);
  const plain = plainExcerpt(note.content, 4000, { title: note.title || title });
  return { title, plain, excerpt: matchSnippet(plain, '', 100), tasks: checklistProgress(note.content),
    search: `${note.title}\n${note.content}\n${(note.tags ?? []).join(' ')}`.toLowerCase() };
}

export function centerListIndex() {
  const entries = new Map<string, { content: string; title: string; tags: PinNote['tags']; value: ReturnType<typeof summarize> }>();
  function summary(note: PinNote) {
    const old = entries.get(note.id);
    if (old && old.title === note.title && old.content === note.content && old.tags === note.tags) return old.value;
    const value = summarize(note);
    entries.set(note.id, { content: note.content, title: note.title, tags: note.tags, value });
    return value;
  }
  function openTodos(note: PinNote) {
    const { done, total } = summary(note).tasks;
    return total - done;
  }
  function filterNotes(notes: PinNote[], scope: string, query: string, quick: QuickFilters) {
    const q = query.trim().toLowerCase();
    return notes.filter(n => (scope === 'desktop' ? n.lifecycle === 'active' && n.placement === 'desktop' : n.lifecycle === scope)
      && (!q || summary(n).search.includes(q)) && passesQuickFilters(n, quick, quick.todo ? openTodos(n) : 0));
  }
  function prune(notes: Record<string, PinNote>) {
    for (const id of entries.keys()) if (!notes[id]) entries.delete(id);
  }
  return { summary, openTodos, filterNotes, prune };
}
