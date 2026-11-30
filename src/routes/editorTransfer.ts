// Route-local UI state shared by same-origin note webviews. Never store note text.
export type Position = { from: number; to: number; scroll: number };
export type Bookmark = Position & { source: boolean; backward: boolean; focus: boolean; title?: { start: number; end: number; direction: 'forward' | 'backward' | 'none' } };
type Surface = 'desktop' | 'center';

const titleSelector = 'input[aria-label="便签标题"]';
let lastField: Element | null = null;
export function rememberEditorFocus(event: FocusEvent) {
  if (!(event.target instanceof Element)) return;
  if (event.target.matches(`${titleSelector}, .source-editor, .ProseMirror`)) lastField = event.target;
}

export function captureBookmark(rich?: Position): Bookmark | undefined {
  const area = document.querySelector<HTMLTextAreaElement>('textarea.source-editor');
  const field = document.querySelector<HTMLInputElement>(titleSelector);
  const title = field && (field === lastField || field === document.activeElement) ? {
    start: field.selectionStart ?? 0, end: field.selectionEnd ?? 0, direction: field.selectionDirection ?? 'none',
  } : undefined;
  if (area) return { source: true, from: area.selectionStart, to: area.selectionEnd,
    backward: area.selectionDirection === 'backward', scroll: area.scrollTop, focus: true, title };
  if (!rich) return;
  const selection = document.getSelection();
  const backward = !!selection?.rangeCount && !selection.isCollapsed &&
    selection.anchorNode === selection.getRangeAt(0).endContainer && selection.anchorOffset === selection.getRangeAt(0).endOffset;
  return { ...rich, source: false, backward, focus: true, title };
}

export function sendBookmark(id: string, destination: Surface, mark?: Bookmark) {
  const key = `pinnote:handoff:${destination}:${id}`;
  try {
    if (mark) localStorage.setItem(key, JSON.stringify(mark));
    else localStorage.removeItem(key);
  } catch { /* Saving the note still works if storage is unavailable. */ }
}

export function receiveBookmark(id: string, destination: Surface): Bookmark | undefined {
  const key = `pinnote:handoff:${destination}:${id}`;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return;
    localStorage.removeItem(key);
    const mark = JSON.parse(raw);
    if (mark && [mark.from, mark.to, mark.scroll].every(Number.isFinite) &&
        mark.from >= 0 && mark.to >= mark.from && typeof mark.source === 'boolean') return mark;
  } catch { /* Missing or outdated UI state. */ }
}

export function richPosition(mark?: Bookmark) {
  if (!mark || mark.source) return;
  return mark.backward ? { from: mark.to, to: mark.from, scroll: mark.scroll } : mark;
}

// Rich initialPosition is applied by Milkdown before it exposes editor-actions.
// Observe this mount only; a tab switch cancels deferred focus/scroll restoration.
// `done` runs once the mark is applied, so a later remount does not replay a stale position.
export function restoreBookmark(node: HTMLElement, { mark, done }: { mark?: Bookmark; done?: () => void } = {}) {
  if (!mark) return;
  const restore = () => {
    if (node.closest('[inert]')) return false;
    const area = node.querySelector<HTMLTextAreaElement>('textarea.source-editor');
    const rich = node.querySelector<HTMLElement>('.ProseMirror');
    if (!area && (!rich || !node.querySelector('.editor-actions'))) return false;
    const focus = () => {
      if (document.activeElement !== document.body && document.activeElement?.matches('input, textarea, [contenteditable=true]')) return;
      const title = mark.title && document.querySelector<HTMLInputElement>(titleSelector);
      (title || area || rich)?.focus({ preventScroll: true });
      if (title && mark.title) title.setSelectionRange(mark.title.start, mark.title.end, mark.title.direction);
    };
    if (mark.focus) {
      focus();
      // A window shown after the editor mounts gives its first control keyboard focus when
      // it becomes key; put the caret back then unless a field already has focus.
      if (document.hasFocus?.() === false) {
        const until = Date.now() + 5000;
        addEventListener('focus', () => setTimeout(() => { if (Date.now() < until) focus(); }), { once: true });
      }
    }
    if (area && mark.source) area.setSelectionRange(mark.from, mark.to, mark.backward ? 'backward' : 'forward');
    const scroll = area ?? node.querySelector<HTMLElement>('.milkdown-host');
    if (scroll) scroll.scrollTop = mark.scroll;
    done?.();
    return true;
  };
  if (restore()) return;
  const observer = new MutationObserver(() => { if (restore()) observer.disconnect(); });
  observer.observe(node, { childList: true, subtree: true });
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    observer.observe(parent, { attributes: true, attributeFilter: ['inert'] });
  }
  return { destroy: () => observer.disconnect() };
}

export class CompositionPendingError extends Error {
  constructor() { super('请先完成输入法选字'); }
}

export function compositionGuard() {
  let target: Node | null = null;
  let timer: ReturnType<typeof setTimeout>;
  return {
    start(event: Event) { clearTimeout(timer); target = event.target as Node | null; },
    // Some webviews deliver the final input immediately after compositionend.
    end() { timer = setTimeout(() => { target = null; }, 0); },
    // Only a field that still has focus can be composing. A remount or focus change can
    // drop compositionend, and that must not block saving, switching or quitting.
    assertReady() {
      const active = document.activeElement;
      if (target && active && active !== document.body && active.contains(target)) throw new CompositionPendingError();
    },
  };
}
