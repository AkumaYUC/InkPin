import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Nodes } from 'mdast';

/**
 * Lightweight inline token parser for the Quick Capture HUD:
 * - `#tag` tokens (outside hex colors and markdown headings) -> tags[]
 * - `@10m`, `@2h`, `@30分`, `@1小时`, `@18:30`, `@今晚`, `@明天`, `@明天9:00` -> reminderAt
 * - Leading `[] ` shorthand -> `- [ ] ` checklist item
 */
export type QuickCaptureParsed = {
  content: string;
  tags: string[];
  tagOverflow: boolean;
  reminderAt: number | null;
  reminderLabel: string;
};

function resolveClock(hours: number, minutes: number, now: number, forceTomorrow = false): number | null {
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  const d = new Date(now);
  if (forceTomorrow) d.setDate(d.getDate() + 1);
  d.setHours(hours, minutes, 0, 0);
  if (!forceTomorrow && d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

export function parseQuickCapture(raw: string, now = Date.now(), literalTags: readonly string[] = [], literalReminder = false): QuickCaptureParsed {
  const tags: string[] = [];
  let reminderAt: number | null = null;
  let reminderLabel = '';

  let tagOverflow = false;
  const protectedRanges: [number, number][] = [];
  function collectCode(node: Nodes) {
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'html') {
      if (node.position) protectedRanges.push([node.position.start.offset!, node.position.end.offset!]);
    } else if ('children' in node) {
      node.children.forEach(collectCode);
    }
  }
  if (/[#@]|^\[\] /m.test(raw)) collectCode(fromMarkdown(raw));
  let range = 0;
  const content = raw.replace(/^\[\](?= )|(^|[^\S\r\n])([#@])([^\s]+)/gm,
    (full, lead: string | undefined, prefix: string | undefined, token: string, offset: number) => {
      const start = offset + (lead?.length ?? 0);
      while (range < protectedRanges.length && protectedRanges[range][1] <= start) range++;
      if (range < protectedRanges.length && protectedRanges[range][0] < offset + full.length) return full;
      if (!prefix) return '- [ ]';
      // Consume at most the single space that separates metadata from prose.
      const separator = lead === ' ' ? '' : lead ?? '';
      if (prefix === '#') {
        if (token.length > 20 || token.includes('#') || /^[0-9a-f]{3}([0-9a-f]{3})?$/i.test(token)) return full;
        const key = token.toLowerCase();
        if (literalTags.includes(key)) return full;
        if (!tags.some(t => t.toLowerCase() === key)) {
          if (tags.length === 8) { tagOverflow = true; return full; }
          tags.push(token);
        }
        return separator;
      }
      if (literalReminder || reminderAt !== null) return full;
      const relMin = token.match(/^(\d+)(?:m|min|分|分钟)$/i);
      if (relMin) {
        const mins = Number(relMin[1]);
        if (mins > 0 && mins <= 10080) {
          reminderAt = now + mins * 60_000;
          reminderLabel = `${mins} 分钟后`;
          return separator;
        }
      }
      const relHour = token.match(/^(\d+)(?:h|hr|小时|时)$/i);
      if (relHour) {
        const hrs = Number(relHour[1]);
        if (hrs > 0 && hrs <= 720) {
          reminderAt = now + hrs * 3_600_000;
          reminderLabel = `${hrs} 小时后`;
          return separator;
        }
      }
      if (token === '今晚' || token.toLowerCase() === 'tonight') {
        const at = resolveClock(20, 0, now);
        if (at) {
          reminderAt = at;
          reminderLabel = new Date(at).getDate() === new Date(now).getDate() ? '今晚 20:00' : '明天 20:00';
          return separator;
        }
      }
      const tom = token.match(/^(?:明天|tomorrow)(?:(\d{1,2})(?::(\d{2}))?)?$/i);
      if (tom) {
        const h = tom[1] ? Number(tom[1]) : 9;
        const m = tom[2] ? Number(tom[2]) : 0;
        const at = resolveClock(h, m, now, true);
        if (at) {
          reminderAt = at;
          reminderLabel = `明天 ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
          return separator;
        }
      }
      const clock = token.match(/^(\d{1,2}):(\d{2})$/);
      if (clock) {
        const h = Number(clock[1]), m = Number(clock[2]);
        const at = resolveClock(h, m, now, false);
        if (at) {
          reminderAt = at;
          const sameDay = new Date(at).getDate() === new Date(now).getDate();
          reminderLabel = `${sameDay ? '今天' : '明天'} ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
          return separator;
        }
      }
      return full;
    });

  return { content, tags, tagOverflow, reminderAt, reminderLabel };
}
