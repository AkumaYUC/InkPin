import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
const exports = {};
runInNewContext(ts.transpileModule(readFileSync('src/lib/releaseNotes.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports });
const { parseReleaseNotes, codeSpans } = exports;

test('release notes split into versions, newest first, with headings and items', () => {
  const md = '# 驻墨 InkPin 1.4.1\n\n简介一句。\n\n## 新功能\n\n- 第一项 `code`\n- 第二项\n  续行\n\n# PinNote 1.3.1（上一版）\n\n旧版说明\n';
  const [latest, older] = parseReleaseNotes(md);
  assert.equal(latest.version, '1.4.1');
  assert.equal(latest.name, '驻墨 InkPin');
  assert.equal(latest.summary, '简介一句。');
  assert.deepEqual([...latest.blocks.map(b => `${b.kind}:${b.text}`)], ['paragraph:简介一句。', 'heading:新功能', 'item:第一项 `code`', 'item:第二项 续行']);
  assert.equal(older.version, '1.3.1');
  assert.equal(older.name, 'PinNote');
});

test('the shipped RELEASE_NOTES.md parses and starts with the package version', () => {
  const releases = parseReleaseNotes(readFileSync('RELEASE_NOTES.md', 'utf8'));
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(releases[0].version, version);
  assert.ok(releases.length >= 10);
  for (const r of releases) assert.ok(r.blocks.length, r.version);
});

test('code spans are split out without touching other text', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(codeSpans('按 `⌘K` 打开'))), [{ code: false, text: '按 ' }, { code: true, text: '⌘K' }, { code: false, text: ' 打开' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(codeSpans('无代码'))), [{ code: false, text: '无代码' }]);
});
