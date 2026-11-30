// Moves done to-dos below open ones in every list, at any depth, for the rich editor.
// Neighbouring lists that hold only to-dos are joined into one: adding to-dos one at a time
// used to leave one list per item, saved with alternating `*` / `-` markers and blank lines.
type PMNode = {
  type: { name: string; create(attrs: unknown, content: PMNode[], marks?: unknown): PMNode };
  attrs: Record<string, unknown>;
  marks: unknown;
  isTextblock: boolean;
  isLeaf: boolean;
  childCount: number;
  nodeSize: number;
  content: { size: number };
  forEach(f: (child: PMNode) => void): void;
};

const isList = (n: PMNode) => n.type.name === 'bullet_list' || n.type.name === 'ordered_list';
const isTask = (n: PMNode) => n.type.name === 'list_item' && n.attrs.checked != null;
const isDone = (n: PMNode) => n.type.name === 'list_item' && n.attrs.checked === true;
const kids = (n: PMNode) => { const out: PMNode[] = []; n.forEach(c => out.push(c)); return out; };
const same = (a: PMNode[], b: PMNode[]) => a.length === b.length && a.every((c, i) => c === b[i]);
const tight = (attrs: Record<string, unknown>) => ('spread' in attrs ? { ...attrs, spread: false } : attrs);
const taskOnly = (list: PMNode) => list.childCount > 0 && kids(list).every(isTask);

function deep(node: PMNode): PMNode {
  if (node.isTextblock || node.isLeaf) return node;
  const before = kids(node), after = arrange(before);
  return same(before, after) ? node : node.type.create(node.attrs, after, node.marks);
}

/** The children with done to-dos sunk; unchanged children keep their identity. */
function arrange(children: PMNode[]): PMNode[] {
  const out: PMNode[] = [];
  for (let i = 0; i < children.length;) {
    const node = children[i];
    if (!isList(node)) { out.push(deep(node)); i++; continue; }
    let j = i + 1;
    if (taskOnly(node)) while (j < children.length && children[j].type === node.type && taskOnly(children[j])) j++;
    const lists = children.slice(i, j).map(list => {
      const items = kids(list), next = items.map(deep);
      return same(items, next) ? list : list.type.create(list.attrs, next, list.marks);
    });
    const items = lists.flatMap(kids);
    const sorted = [...items.filter(c => !isDone(c)), ...items.filter(isDone)];
    if (lists.length === 1 && same(items, sorted)) out.push(...lists);
    else if (lists.length === 1) out.push(node.type.create(node.attrs, sorted, node.marks));
    // Joined one-item lists become a tight list: no blank line between to-dos.
    else out.push(node.type.create(tight(node.attrs), sorted.map(c => c.type.create(tight(c.attrs), kids(c), c.marks)), node.marks));
    i = j;
  }
  return out;
}

/** The smallest top-level range to replace, or null when the checklists are already tidy. */
export function sinkCompleted(doc: PMNode): { from: number; to: number; nodes: PMNode[] } | null {
  const before = kids(doc), after = arrange(before);
  if (same(before, after)) return null;
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const size = (nodes: PMNode[]) => nodes.reduce((sum, n) => sum + n.nodeSize, 0);
  return {
    from: size(before.slice(0, head)),
    to: doc.content.size - size(before.slice(before.length - tail)),
    nodes: after.slice(head, after.length - tail),
  };
}
