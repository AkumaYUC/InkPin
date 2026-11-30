// Splits RELEASE_NOTES.md (newest first, one "# Name x.y.z" heading per version) into
// plain blocks the changelog dialog renders without HTML injection.

export type NoteBlock = { kind: 'heading' | 'paragraph' | 'item'; text: string };
export type Release = { version: string; name: string; summary: string; blocks: NoteBlock[] };

export function parseReleaseNotes(markdown: string): Release[] {
  const releases: Release[] = [];
  for (const chunk of markdown.split(/^# /m).slice(1)) {
    const [heading, ...lines] = chunk.split('\n');
    const version = heading.match(/\d+\.\d+\.\d+/)?.[0];
    if (!version) continue;
    const blocks: NoteBlock[] = [];
    let paragraph: string[] = [];
    const flush = () => { if (paragraph.length) blocks.push({ kind: 'paragraph', text: paragraph.join('') }); paragraph = []; };
    for (const line of lines) {
      if (/^##\s+/.test(line)) { flush(); blocks.push({ kind: 'heading', text: line.replace(/^##\s+/, '').trim() }); }
      else if (/^- /.test(line)) { flush(); blocks.push({ kind: 'item', text: line.slice(2).trim() }); }
      else if (!line.trim()) flush();
      else if (/^\s+\S/.test(line) && blocks.at(-1)?.kind === 'item' && !paragraph.length) blocks.at(-1)!.text += ` ${line.trim()}`;
      else paragraph.push(line.trim());
    }
    flush();
    releases.push({
      version,
      name: heading.replace(/（.*?）/g, '').replace(version, '').trim(),
      summary: blocks.find(b => b.kind === 'paragraph')?.text ?? '',
      blocks,
    });
  }
  return releases;
}

/** Splits text on `code` spans so they can be rendered as <code> without {@html}. */
export function codeSpans(text: string): { code: boolean; text: string }[] {
  return text.split(/(`[^`]+`)/).filter(Boolean).map(part =>
    part.startsWith('`') && part.endsWith('`') && part.length > 2 ? { code: true, text: part.slice(1, -1) } : { code: false, text: part });
}
