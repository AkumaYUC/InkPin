import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { createRequire } from 'node:module';

const exports = {};
runInNewContext(
  ts.transpileModule(readFileSync('src/lib/quickCapture.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText,
  { exports, require: createRequire(import.meta.url) },
);
const { parseQuickCapture } = exports;

test('keeps fenced code, indentation, blank lines and Markdown hard breaks byte for byte', () => {
  const raw = '\n```python\r\n    if ready:  #TODO\r\n        run(" @30m")\r\n```\r\nline  \r\nnext\t  \n';
  const result = parseQuickCapture(raw);
  assert.equal(result.content, raw);
  assert.equal(result.tags.length, 0);
  assert.equal(result.reminderAt, null);
});

test('protects nested fences, inline and indented code while accepting adjacent metadata', () => {
  const code = '> ~~~\n> [] #inside @2h\n> ~~~\n\n    #script @1h\n\nUse ``a ` #literal @30m b``';
  const result = parseQuickCapture(`${code} #real`);
  assert.equal(result.content, code);
  assert.deepEqual([...result.tags], ['real']);
  assert.equal(result.reminderAt, null);
});

test('keeps overflow and overlong tags whole', () => {
  const long = '#' + 'a'.repeat(21);
  const result = parseQuickCapture(`text #a #b #c #d #e #f #g #h #ninth ${long}  `);
  assert.equal(result.tags.length, 8);
  assert.equal(result.content, `text #ninth ${long}  `);
  assert.equal(result.tagOverflow, true);
});

test('declined metadata stays literal through submission, including repeated tags', () => {
  const raw = 'draft  #Keep #real @30m #keep  ';
  const result = parseQuickCapture(raw, Date.now(), ['keep'], true);
  assert.equal(result.content, 'draft  #Keep @30m #keep  ');
  assert.deepEqual([...result.tags], ['real']);
  assert.equal(result.reminderAt, null);
});

test('tonight after 20:00 names the actual next day across a year boundary', () => {
  const result = parseQuickCapture('call @今晚', new Date(2026, 11, 31, 21).getTime());
  assert.equal(result.reminderAt, new Date(2027, 0, 1, 20).getTime());
  assert.equal(result.reminderLabel, '明天 20:00');
});

test('extracts inline #tags and @relative reminders while keeping text clean', () => {
  const now = new Date(2026, 4, 10, 14, 0, 0).getTime();
  const res = parseQuickCapture('买牛奶 #生活 #待办 @30m', now);
  assert.equal(res.content, '买牛奶');
  assert.deepEqual(JSON.parse(JSON.stringify(res.tags)), ['生活', '待办']);
  assert.equal(res.reminderAt, now + 30 * 60_000);
  assert.equal(res.reminderLabel, '30 分钟后');
});

test('supports [] checklist shorthand, @clock times, and preserves hex colors and markdown headings', () => {
  const now = new Date(2026, 4, 10, 14, 0, 0).getTime();
  const res = parseQuickCapture('[] 配色使用 #2563eb @18:30 #设计', now);
  assert.equal(res.content, '- [ ] 配色使用 #2563eb');
  assert.deepEqual(JSON.parse(JSON.stringify(res.tags)), ['设计']);
  assert.equal(res.reminderAt, new Date(2026, 4, 10, 18, 30, 0).getTime());
  assert.equal(res.reminderLabel, '今天 18:30');

  const heading = parseQuickCapture('# 项目周报\n整理进度 @明天10:00', now);
  assert.equal(heading.content, '# 项目周报\n整理进度');
  assert.deepEqual(JSON.parse(JSON.stringify(heading.tags)), []);
  assert.equal(heading.reminderAt, new Date(2026, 4, 11, 10, 0, 0).getTime());
  assert.equal(heading.reminderLabel, '明天 10:00');
});
