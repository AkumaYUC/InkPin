const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;
const TASK_RE = /^(\s*)(?:[-*+]|\d+[.)])[\t\p{Zs}]+\[([ xX])\](?=\s|$)/u;

function parseTaskLine(line: string) {
  const match = TASK_RE.exec(line);
  if (!match) return;
  return {
    indent: match[1].length,
    checked: match[2] !== ' ',
    markOffset: match[0].length - 2,
    body: line.slice(match[0].length),
  };
}

// Offsets refer to the original document. Parsing uses the text without its line ending.
function* checklistLines(markdown: string) {
  let fence = '';
  let start = 0;
  let lineIndex = 0;
  for (const raw of markdown.split('\n')) {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const ending = raw.slice(text.length) + (start + raw.length < markdown.length ? '\n' : '');
    const marker = FENCE_RE.exec(text);
    const insideFence = Boolean(fence);
    if (marker) {
      const run = marker[1];
      const rest = text.slice(marker[0].length);
      if (!fence && (run[0] === '~' || !rest.includes('`'))) {
        fence = run;
      } else if (fence && run[0] === fence[0] && run.length >= fence.length && !rest.trim()) {
        fence = '';
      }
    }
    const task = insideFence || fence ? undefined : parseTaskLine(text);
    yield { text, ending, start, lineIndex, insideFence, task };
    start += raw.length + 1;
    lineIndex++;
  }
}

export function checklistProgress(markdown: string) {
  let total = 0;
  let done = 0;
  for (const { task } of checklistLines(markdown)) {
    if (!task) continue;
    total++;
    if (task.checked) done++;
  }
  return { total, done };
}

/** Sink completed peers within each list, keeping continuations attached and line endings in place. */
export function moveCompletedToBottom(markdown: string): string {
  const lines = Array.from(checklistLines(markdown));
  let i = 0;
  while (i < lines.length) {
    const first = lines[i].task;
    if (!first) { i++; continue; }
    const start = i;
    const items: { checked: boolean; text: string[]; gap?: string }[] = [];
    while (lines[i]?.task?.indent === first.indent) {
      const { task, text } = lines[i++];
      const body = [text];
      while (i < lines.length && lines[i].text.search(/\S/) > first.indent) {
        body.push(lines[i++].text);
        // An indented fence belongs to this item, including its unindented code and closer.
        while (lines[i]?.insideFence) body.push(lines[i++].text);
      }
      // A blank between loose peers stays between items when their lengths differ.
      const hasGap = lines[i]?.text.trim() === '' && lines[i + 1]?.task?.indent === first.indent;
      items.push({ checked: task!.checked, text: body, gap: hasGap ? lines[i++].text : undefined });
    }
    let dest = start;
    const sorted = [...items].sort((a, b) => Number(a.checked) - Number(b.checked));
    for (const [index, item] of sorted.entries()) {
      for (const text of item.text) lines[dest++].text = text;
      const gap = items[index].gap;
      if (gap !== undefined) lines[dest++].text = gap;
    }
  }
  return lines.map(({ text, ending }) => text + ending).join('');
}

/** Extract unfinished items for rolling over to a new note. */
export function extractOpenTasks(markdown: string): { openMarkdown: string; count: number } {
  const open: string[] = [];
  for (const { task } of checklistLines(markdown)) {
    if (task && !task.checked) open.push('- [ ] ' + task.body.trimStart());
  }
  return { openMarkdown: open.join('\n'), count: open.length };
}

export type ChecklistItem = { lineIndex: number; checked: boolean; text: string };

export function taskToggleError(error: unknown, retry: string): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/VERSION_CONFLICT|TASK_CHANGED/.test(message)) return `待办已更新，${retry}`;
  if (message.includes('EDITOR_BUSY')) return '便签有未保存的修改，请保存后重试';
  return `勾选未保存：${message.replace(/^[A-Z_]+:\s*/, '')}`;
}

/** List real checklist items with their exact 0-based line index. */
export function listTasks(markdown: string): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  for (const { lineIndex, task } of checklistLines(markdown)) {
    if (task) items.push({ lineIndex, checked: task.checked, text: task.body.trim() });
  }
  return items;
}

/** Change only the mark at an exact 0-based task line. */
export function toggleTaskAtLine(markdown: string, lineIndex: number): string {
  for (const line of checklistLines(markdown)) {
    if (line.lineIndex !== lineIndex) continue;
    if (!line.task) break;
    const mark = line.start + line.task.markOffset;
    return markdown.slice(0, mark) + (line.task.checked ? ' ' : 'x') + markdown.slice(mark + 1);
  }
  return markdown;
}

export type CodeBlock = { lang: string; code: string };

/** Extract fenced code blocks (``` or ~~~) with language hint and verbatim code content. */
export function extractCodeBlocks(markdown: string): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  let fence = '';
  let lang = '';
  let buf: string[] = [];
  for (const line of markdown.split('\n')) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([\w-]*)/);
    if (!fence && marker) {
      fence = marker[1];
      lang = marker[2] ?? '';
      buf = [];
      continue;
    }
    if (fence) {
      const close = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
        const code = buf.join('\n').trimEnd();
        if (code) blocks.push({ lang, code });
        fence = '';
        lang = '';
        buf = [];
      } else {
        buf.push(line);
      }
    }
  }
  return blocks;
}
