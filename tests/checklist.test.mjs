import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/checklist.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
});
const checklist = await import(`data:text/javascript,${encodeURIComponent(outputText)}`);

const cases = JSON.parse(readFileSync(new URL('./fixtures/checklist-cases.json', import.meta.url), 'utf8'));
for (const sample of cases) {
  test(sample.name, () => {
    for (const ending of ['\n', '\r\n']) {
      const markdown = sample.markdown.replace(/\r?\n/g, ending);
      assert.deepEqual(checklist.listTasks(markdown), sample.items);
      assert.deepEqual(checklist.checklistProgress(markdown), sample.progress);
    }
  });
}

test('mixed markdown task progress excludes code examples',()=>{
  const p=checklist.checklistProgress('正文\n- [ ] 未完成\n- [X] 完成\n```md\n- [x] 示例\n```\n1. [x] 有序任务\n~~~\n- [ ] 示例\n~~~');
  assert.equal(p.total,3);assert.equal(p.done,2);
});

test('moveCompletedToBottom sinks checked items per list while skipping fenced code blocks', () => {
  const input = [
    '# 清单',
    '- [x] 已完成 A',
    '- [ ] 未完成 1',
    '  续行说明',
    '- [X] 已完成 B',
    '- [ ] 未完成 2',
    '',
    '```md',
    '- [x] 代码示例不动',
    '- [ ] 代码示例2',
    '```',
  ].join('\n');
  const out = checklist.moveCompletedToBottom(input);
  assert.equal(out, [
    '# 清单',
    '- [ ] 未完成 1',
    '  续行说明',
    '- [ ] 未完成 2',
    '- [x] 已完成 A',
    '- [X] 已完成 B',
    '',
    '```md',
    '- [x] 代码示例不动',
    '- [ ] 代码示例2',
    '```',
  ].join('\n'));
});

test('extractOpenTasks gathers only unchecked items outside code fences', () => {
  const res = checklist.extractOpenTasks('说明\n* [ ] 任务一\n- [x] 已完成\n1. [ ] 任务二\n```\n- [ ] 示例代码\n```');
  assert.equal(res.count, 2);
  assert.equal(res.openMarkdown, '- [ ] 任务一\n- [ ] 任务二');
});

test('listTasks and toggleTaskAtLine preserve exact line indexes and ignore fenced blocks', () => {
  const md = ['标题', '- [ ] 第一项', '```md', '- [ ] 示例', '```', '- [x] 第二项'].join('\n');
  const items = checklist.listTasks(md);
  assert.deepEqual(items, [
    { lineIndex: 1, checked: false, text: '第一项' },
    { lineIndex: 5, checked: true, text: '第二项' },
  ]);
  const toggled = checklist.toggleTaskAtLine(md, 1);
  assert.equal(toggled.split('\n')[1], '- [x] 第一项');
  // Attempting to toggle inside a code fence leaves markdown untouched.
  assert.equal(checklist.toggleTaskAtLine(md, 3), md);
});

test('extractCodeBlocks collects fenced blocks with language labels', () => {
  const md = '正文\n```ts\nconst a = 1;\n```\n中间\n~~~bash\necho hi\n~~~';
  const blocks = checklist.extractCodeBlocks(md);
  assert.deepEqual(blocks, [
    { lang: 'ts', code: 'const a = 1;' },
    { lang: 'bash', code: 'echo hi' },
  ]);
});

test('tasks in imported CRLF Markdown appear at their original line index', () => {
  const md = '# 清单\r\n  12)\t[ ]  核对 [x] 项\t\r\n- [ ] 其他';
  assert.deepEqual(checklist.listTasks(md)[0], { lineIndex: 1, checked: false, text: '核对 [x] 项' });
});

test('toggle changes only the checkbox character, including on empty and final lines', () => {
  for (const eol of ['\n', '\r\n']) {
    const source = ['说明📌', '- [ ]', '12)\t[X]  保留 [x]\t', '~~~', '- [x]', '~~~', '- [x]tight', '- [x]'].join(eol);
    const checked = source.replace('- [ ]', '- [x]');
    assert.equal(checklist.toggleTaskAtLine(source, 1), checked);
    assert.equal(checklist.toggleTaskAtLine(checked, 1), source);
    assert.equal(checklist.toggleTaskAtLine(source, 2), source.replace('[X]', '[ ]'));
    assert.equal(checklist.toggleTaskAtLine(source, 7), source.replace(/- \[x\]$/, '- [ ]'));
    for (const index of [3, 4, 6, -1, 8]) assert.equal(checklist.toggleTaskAtLine(source, index), source);
  }
});

test('rollover normalizes empty open tasks and the result can be parsed again', () => {
  const rolled = checklist.extractOpenTasks('12)\t[ ]\r\n* [ ]   \r\n- [X]\r\n- [ ]tight\r\n~~~\r\n- [ ]\r\n~~~');
  assert.deepEqual(rolled, { openMarkdown: '- [ ] \n- [ ] ', count: 2 });
  assert.deepEqual(checklist.checklistProgress(rolled.openMarkdown), { total: 2, done: 0 });
});

test('moving empty tasks preserves CRLF, continuation lines and the final newline convention', () => {
  const before = '- [X]\r\n- [ ] \r\n  续行\r\n- [x]   \r\n- [ ]';
  const after = '- [ ] \r\n  续行\r\n- [ ]\r\n- [X]\r\n- [x]   ';
  for (const suffix of ['', '\r\n', '\r\n\r\n正文']) {
    assert.equal(checklist.moveCompletedToBottom(before + suffix), after + suffix);
  }
  assert.equal(checklist.moveCompletedToBottom('- [X]\r\n- [ ]\n- [x]'), '- [ ]\r\n- [X]\n- [x]');
  assert.equal(checklist.moveCompletedToBottom('- [x]\r\n \t\r\n- [ ]\r\n  续行'), '- [ ]\r\n  续行\r\n \t\r\n- [x]');
});

test('an indented code fence stays with its parent task when sinking', () => {
  const fenced = ['  ~~~~md', '- [X] example', '', '- [ ] example', '  ~~~~'];
  const before = ['- [x] parent', ...fenced, '- [ ] sibling'].join('\r\n');
  const after = ['- [ ] sibling', '- [x] parent', ...fenced].join('\r\n');
  assert.equal(checklist.moveCompletedToBottom(before), after);
});
