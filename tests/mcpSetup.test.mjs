import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
const exports = {};
runInNewContext(ts.transpileModule(readFileSync('src/lib/mcpSetup.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports });
const { clientGuides, mcpServersJson, setupPrompt, quoteArg } = exports;

const mac = {
  node: '/opt/homebrew/bin/node',
  script: '/Applications/InkPin.app/Contents/Resources/mcp/pinnote-mcp.mjs',
  connection: '/Users/me/Library/Application Support/com.pinnote.app/mcp-connection.json',
};

test('shell arguments are quoted only when needed', () => {
  assert.equal(quoteArg('/usr/bin/node'), '/usr/bin/node');
  assert.equal(quoteArg('/a b/c'), "'/a b/c'");
  assert.equal(quoteArg("/it's"), `'/it'\\''s'`);
  assert.equal(quoteArg('C:\\Program Files\\nodejs\\node.exe', true), '"C:\\Program Files\\nodejs\\node.exe"');
});

test('every client gets the resolved paths, with spaces kept intact', () => {
  const guides = clientGuides(mac);
  assert.deepEqual([...guides.map(g => g.id)], ['claude', 'codex', 'opencode', 'antigravity', 'workbuddy', 'pi']);
  const claude = guides.find(g => g.id === 'claude').snippet;
  assert.equal(claude, `claude mcp add -s user inkpin -- /opt/homebrew/bin/node ${mac.script} '${mac.connection}'`);
  const opencode = JSON.parse(guides.find(g => g.id === 'opencode').snippet);
  assert.deepEqual(opencode.mcp.inkpin, { type: 'local', command: [mac.node, mac.script, mac.connection], enabled: true });
  const shared = JSON.parse(mcpServersJson(mac));
  assert.deepEqual(shared.mcpServers.inkpin, { command: mac.node, args: [mac.script, mac.connection] });
});

test('the setup prompt carries the paths and asks the agent to skip missing clients', () => {
  const prompt = setupPrompt(mac);
  assert.ok(prompt.includes(mac.script) && prompt.includes(mac.connection) && prompt.includes(mac.node));
  for (const name of ['Claude Code', 'Codex', 'OpenCode', 'Antigravity', 'WorkBuddy', 'Pi']) assert.ok(prompt.includes(`### ${name}`), name);
  assert.match(prompt, /没安装的直接跳过/);
  assert.match(prompt, /不要再加一条重复的/);
  assert.doesNotMatch(prompt, /没找到 Node\.js 的绝对路径/);
  assert.match(setupPrompt({ ...mac, node: 'node' }), /没找到 Node\.js 的绝对路径/);
});
