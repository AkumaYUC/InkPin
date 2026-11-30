import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { Schema } from '@milkdown/kit/prose/model';

const code = ts.transpileModule(readFileSync(new URL('../src/lib/sinkCompleted.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { sinkCompleted } = await import(`data:text/javascript,${encodeURIComponent(code)}`);

const schema = new Schema({ nodes: {
  doc: { content: 'block+' }, text: {},
  paragraph: { content: 'text*', group: 'block' },
  bullet_list: { content: 'list_item+', group: 'block' },
  ordered_list: { content: 'list_item+', group: 'block' },
  list_item: { content: 'paragraph block*', attrs: { checked: { default: null } } },
} });
const p = text => schema.nodes.paragraph.create(null, text ? schema.text(text) : null);
const item = (text, checked = null, ...nested) => schema.nodes.list_item.create({ checked }, [p(text), ...nested]);
const list = (...items) => schema.nodes.bullet_list.create(null, items);
const doc = (...blocks) => schema.nodes.doc.create(null, blocks);
function apply(d) {
  const change = sinkCompleted(d);
  if (!change) return null;
  return d.replace(change.from, change.to, new (d.slice(0).constructor)(schema.nodes.doc.create(null, change.nodes).content, 0, 0));
}
const outline = d => { const out = []; d.descendants(n => { if (n.type.name === 'list_item') out.push(`${n.attrs.checked === true ? 'x' : n.attrs.checked === false ? 'o' : '-'}${n.firstChild.textContent}`); }); return out.join(' '); };

test('one-item to-do lists left by adding to-dos one at a time sort as one list', () => {
  const before = doc(list(item('a', false)), list(item('b', true)), list(item('c', false)), list(item('d', false)), p('tail'));
  const after = apply(before);
  assert.equal(outline(after), 'oa oc od xb');
  assert.equal(after.childCount, 2);
  assert.equal(after.lastChild.textContent, 'tail');
});

test('to-dos nested under another item are sorted too', () => {
  const after = apply(doc(list(item('project', null, list(item('a', true), item('b', false))))));
  assert.equal(outline(after), '-project ob xa');
});

test('a sorted checklist is left alone; split to-do lists in order are joined', () => {
  assert.equal(sinkCompleted(doc(list(item('a', false), item('b', true)))), null);
  assert.equal(sinkCompleted(doc(p('no tasks'))), null);
  const joined = apply(doc(list(item('a', false)), list(item('b', true))));
  assert.equal(outline(joined), 'oa xb');
  assert.equal(joined.childCount, 1);
});

test('lists with plain items are sorted on their own, never merged with neighbours', () => {
  const after = apply(doc(list(item('a', true), item('plain')), list(item('b', false))));
  assert.equal(outline(after), '-plain xa ob');
  assert.equal(after.childCount, 2);
});
