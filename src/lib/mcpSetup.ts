// Builds the per-client MCP snippets and the "paste into any agent" setup prompt from the
// paths the app resolved itself, so nothing has to be edited by hand.

export type McpPaths = {
  /** Absolute Node.js path, or plain `node` when it could not be found. */
  node: string;
  /** The adapter shipped inside the app. */
  script: string;
  /** Port/token descriptor in the app data folder. */
  connection: string;
  windows?: boolean;
};

export type ClientId = 'claude' | 'codex' | 'opencode' | 'antigravity' | 'workbuddy' | 'pi';

export type ClientGuide = {
  id: ClientId;
  name: string;
  /** Where the setting ends up, shown next to the snippet. */
  where: string;
  /** A shell command or a config fragment, ready to paste. */
  snippet: string;
  kind: 'command' | 'json';
  /** What the user still has to do afterwards, if anything. */
  after?: string;
};

export const SERVER_NAME = 'inkpin';

/** Quote one shell argument: single quotes on macOS/Linux, double quotes on Windows. */
export function quoteArg(value: string, windows = false) {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  return windows ? `"${value.replace(/"/g, '\\"')}"` : `'${value.replace(/'/g, `'\\''`)}'`;
}

function launch(paths: McpPaths) {
  return { command: paths.node, args: [paths.script, paths.connection] };
}

function commandLine(paths: McpPaths) {
  return [paths.node, paths.script, paths.connection].map(v => quoteArg(v, paths.windows)).join(' ');
}

/** The standard `mcpServers` block most clients accept. */
export function mcpServersJson(paths: McpPaths) {
  return JSON.stringify({ mcpServers: { [SERVER_NAME]: launch(paths) } }, null, 2);
}

export function clientGuides(paths: McpPaths): ClientGuide[] {
  const run = commandLine(paths);
  const { command, args } = launch(paths);
  return [
    { id: 'claude', name: 'Claude Code', where: '用户级，所有项目可用', kind: 'command',
      snippet: `claude mcp add -s user ${SERVER_NAME} -- ${run}` },
    { id: 'codex', name: 'Codex', where: '~/.codex/config.toml，CLI 与桌面版共用', kind: 'command',
      snippet: `codex mcp add ${SERVER_NAME} -- ${run}` },
    { id: 'opencode', name: 'OpenCode', where: '~/.config/opencode/opencode.json 的 "mcp"', kind: 'json',
      snippet: JSON.stringify({ mcp: { [SERVER_NAME]: { type: 'local', command: [command, ...args], enabled: true } } }, null, 2) },
    { id: 'antigravity', name: 'Antigravity', where: '~/.gemini/config/mcp_config.json', kind: 'json',
      snippet: mcpServersJson(paths), after: '保存后在 MCP Servers 面板刷新' },
    { id: 'workbuddy', name: 'WorkBuddy', where: '~/.workbuddy/mcp.json（不是 .mcp.json）', kind: 'json',
      snippet: mcpServersJson(paths), after: '重启 WorkBuddy，并在 MCP 列表里点“信任”' },
    { id: 'pi', name: 'Pi', where: '~/.pi/agent/mcp.json', kind: 'command',
      snippet: `pi mcp add ${SERVER_NAME} -- ${run}` },
  ];
}

/** One prompt the user pastes into any agent session; the agent detects and configures
 * every installed client itself and skips the rest. */
export function setupPrompt(paths: McpPaths) {
  const { command, args } = launch(paths);
  const guides = clientGuides(paths);
  const os = paths.windows ? 'Windows' : 'macOS / Linux';
  const nodeUnknown = !/[\\/]/.test(paths.node);
  const test = paths.windows
    ? `'{"jsonrpc":"2.0","id":1,"method":"initialize"}' | & ${commandLine(paths)}   # PowerShell`
    : `printf '%s\\n' '{"jsonrpc":"2.0","id":1,"method":"initialize"}' | ${commandLine(paths)}`;
  return `请帮我把 InkPin（驻墨，本机便签应用）的 MCP 服务接入这台电脑上已安装的 AI 客户端。下面的路径由 InkPin 自动生成，直接使用即可。

## 服务信息
- 服务名：${SERVER_NAME}
- 传输：stdio
- 启动命令 command：${command}
- 参数 args：${JSON.stringify(args)}
- 系统：${os}
${nodeUnknown ? `- InkPin 没找到 Node.js 的绝对路径。请先用 \`${paths.windows ? 'where node' : 'command -v node'}\` 找到它，并在下面所有配置里用这个绝对路径替换 \`node\`（桌面客户端从程序坞启动时 PATH 很短，写 node 可能找不到）。\n` : ''}
## 步骤
1. 检查：\`${quoteArg(command, paths.windows)} --version\` 能运行且版本 ≥ 18，脚本文件存在。任一不满足就停下来告诉我原因，不要继续。${/[\\/](\.nvm|fnm|\.volta|\.asdf)[\\/]/.test(paths.node) ? `
   这个 Node 在版本管理器的版本目录里，以后卸载这个版本会失效。如果 /opt/homebrew/bin/node 或 /usr/local/bin/node 存在且版本 ≥ 18，下面的配置改用它。` : ''}
2. 自检脚本：运行下面这条命令，应返回含 "serverInfo" 的一行 JSON：
   ${test}
3. 逐个判断下面的客户端是否安装（命令可用，或它的配置目录存在）。没安装的直接跳过，不要替它创建目录或配置文件。
4. 对已安装的客户端写入用户级配置：
   - 如果已有指向 pinnote-mcp.mjs 的条目（名字可能是 pinnote 或 ${SERVER_NAME}），更新它，不要再加一条重复的。
   - 手动改 JSON / TOML 前先把原文件备份为同目录的 .bak，只改 MCP 那一段，其余内容、注释和格式保持不变。
   - 只改用户级配置，不要改任何项目里的配置文件。
${guides.map(g => `\n### ${g.name}（${g.where}）\n${g.kind === 'command'
    ? `运行（已存在同名条目时先删除再添加，比如 \`${g.id} mcp remove ${g.id === 'claude' ? '-s user ' : ''}${SERVER_NAME}\`）：\n\`\`\`\n${g.snippet}\n\`\`\``
    : `把下面的条目合并进去（客户端已安装但文件还没有时，新建这个文件）：\n\`\`\`json\n${g.snippet}\n\`\`\``}${clientNote(g.id)}${g.after ? `\n完成后需要我：${g.after}。` : ''}`).join('\n')}

## 验证与汇报
5. 能用命令验证的就验证：\`claude mcp list\`、\`codex mcp list\`、\`pi mcp list\`。
6. 最后用一张表汇报：客户端 / 是否安装 / 做了什么（新增、更新、跳过）/ 配置文件位置 / 还需要我手动做什么。
7. 提醒我：InkPin 要保持运行，并在「设置 → 集成」打开「启用本地 MCP」，工具才能真正调用；需要让 agent 改便签时，再打开「允许客户端修改便签」。

不要读取或修改 InkPin 数据目录里除上面连接文件以外的任何文件。`;
}

function clientNote(id: ClientId) {
  if (id === 'codex') return '\n也可以直接在 ~/.codex/config.toml 里写 `[mcp_servers.inkpin]`，含 command 和 args 两项。';
  if (id === 'opencode') return '\n如果用的是 opencode.jsonc，就改那个文件；顶层已有 "mcp" 时只往里加 inkpin。';
  if (id === 'antigravity') return '\n较旧版本用 ~/.gemini/antigravity/mcp_config.json：两个文件都存在时改新路径，只有旧文件时改旧文件。';
  if (id === 'pi') return '\n设置了 PI_CODING_AGENT_DIR 时，配置在那个目录下的 mcp.json。';
  return '';
}
