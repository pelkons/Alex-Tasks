'use strict';
// Claude Code (`claude -p`): the tool restrictions are enforced by the CLI itself (allow and deny lists), the most complete of the CLI adapters.
const { capture, agentEnv, clip } = require('./util');

function parseStream(text) {
  let result = null, mcpServers = null; const toolCalls = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'result') result = o;
    if (o.type === 'system' && o.subtype === 'init' && Array.isArray(o.mcp_servers)) mcpServers = o.mcp_servers.map((m) => ({ name: m.name, status: m.status }));
    if (o.type === 'assistant') for (const c of o.message?.content || []) if (c.type === 'tool_use') toolCalls.push({ name: c.name, input: c.input });
  }
  return { result, toolCalls, mcpServers };
}

// The tool set follows the options exactly: Bash only when commands are allowed, Read/Edit/Write only when paths are given, WebSearch and WebFetch only for
// `web: true` (the isolated /s run: no commands, no files, nothing of the owner's data).
function toolList({ allowedCommands = ['mesimot'], readPaths = [], writePaths = [], web = false }) {
  return [...(allowedCommands.length ? ['Bash'] : []), ...(readPaths.length ? ['Read'] : []), ...(writePaths.length ? ['Edit', 'Write'] : []), ...(web ? ['WebSearch', 'WebFetch'] : [])];
}
// Claude Code permission rules: a path starting with a single / is relative to the project root; an ABSOLUTE path needs //
const absRule = (p) => (String(p).startsWith('/') ? '/' + p : p);
// The built-in MCP server (docs/MCP.md): `mcp: { command, args, env }` becomes the inline config, and ONE allow rule opens every tool of that server.
// Without `mcp` the config stays empty. The environment of the server must hold no secret: the process reads the token itself (env or env file).
// The assistant must read ONLY its own instructions (agent/CLAUDE.md). `--setting-sources project` does not stop Claude Code from loading the server account's personal
// CLAUDE.md (instructions written for whoever administers the machine, with their own mail routines), which made the assistant try those routines.
function userMemoryFiles(env = process.env) {
  const path = require('path'), os = require('os');
  const dirs = [path.join(os.homedir(), '.claude'), ...(env.CLAUDE_CONFIG_DIR ? [env.CLAUDE_CONFIG_DIR] : [])];
  return [...new Set(dirs.flatMap((d) => [path.join(d, 'CLAUDE.md'), path.join(d, 'rules', '**')]))];
}
const MCP_NAME = 'mesimot';
function mcpConfig(mcp) {
  if (!mcp) return '{"mcpServers":{}}';
  for (const [k, v] of Object.entries(mcp.env || {})) if (/token|secret|password|key/i.test(k) || (process.env.MESIMOT_TOKEN && String(v) === process.env.MESIMOT_TOKEN)) throw new Error(`the MCP environment must not carry a secret (${k})`);
  return JSON.stringify({ mcpServers: { [MCP_NAME]: { command: mcp.command, args: mcp.args || [], env: mcp.env || {} } } });
}
// Agent Skills (docs/SKILLS.md): `skills: true` lets the model open the skills in agent/.claude/skills with the Skill tool. Only OUR skills are listed:
// the bundled ones (and the few that survive disableBundledSkills) are switched off, each listed skill costs tokens on every turn.
const BUNDLED_LEFT = ['design', 'doctor', 'plugin-authoring'];
const skillSettings = () => ({ disableBundledSkills: true, skillOverrides: Object.fromEntries(BUNDLED_LEFT.map((n) => [n, 'off'])) });
function buildArgs({ prompt, allowedCommands = ['mesimot'], readPaths = [], writePaths = [], web = false, model, effort, fallbackModel, maxTurns = 40, mcp = null, skills = false, ...opts }) {
  return ['-p', ...(opts.stdin ? [] : [prompt]), '--model', model || 'sonnet', ...(effort ? ['--effort', effort] : []), ...(fallbackModel ? ['--fallback-model', fallbackModel] : []), '--tools', [...toolList({ allowedCommands, readPaths, writePaths, web }), ...(skills ? ['Skill'] : [])].join(','),
    '--allowedTools', ...allowedCommands.map((c) => `Bash(${c}:*)`), ...(skills ? ['Skill'] : []), ...(mcp ? [`mcp__${MCP_NAME}`] : []), ...readPaths.map((p) => `Read(${absRule(p)}/**)`), ...writePaths.flatMap((p) => [`Edit(${absRule(p)}/**)`, `Write(${absRule(p)}/**)`]), ...(web ? ['WebSearch', 'WebFetch'] : []),
    '--disallowedTools', ...(web && !allowedCommands.length ? ['Bash', 'Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep', 'Task'] : ['Bash(*>*)', 'Bash(*<*)', 'Bash(*`*)', 'Bash(*$(*)']),
    '--permission-mode', 'dontAsk', '--max-turns', String(maxTurns), '--output-format', 'stream-json', '--verbose', '--setting-sources', 'project', '--settings', JSON.stringify({ claudeMdExcludes: userMemoryFiles(), ...(skills ? skillSettings() : {}) }),
    '--strict-mcp-config', '--mcp-config', mcpConfig(mcp), '--no-session-persistence'];
}

function create({ bin = process.env.MESIMOT_CLAUDE_BIN || 'claude' } = {}) {
  return {
    name: 'claude-code',
    instructionsFile: 'CLAUDE.md',
    supportsWeb: true,
    async run(opts) {
      // one argv entry is limited to 128 KB by the kernel (spawn E2BIG): a big prompt (a long thread, many people) goes through stdin
      const big = Buffer.byteLength(String(opts.prompt || '')) > 100000;
      const { stdout, stderr, code, timedOut } = await capture(bin, buildArgs({ ...opts, stdin: big }), { ...(big ? { input: String(opts.prompt) } : {}), cwd: opts.workdir, env: agentEnv({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', ...require('./util').claudeTokenEnv(), ...(opts.env || {}) }), timeoutMs: opts.timeoutMs });
      const { result, toolCalls, mcpServers } = parseStream(stdout);
      let text = null, error = null;
      if (result) { text = result.is_error ? null : String(result.result ?? ''); if (result.is_error) error = clip(result.result, 500); }
      else error = timedOut ? 'timed out' : `claude exited with code ${code}: ${clip(stderr || stdout, 400)}`;
      return { text, toolCalls, usage: { turns: result?.num_turns ?? null, input_tokens: result?.usage?.input_tokens ?? null, output_tokens: result?.usage?.output_tokens ?? null, cache_read_tokens: result?.usage?.cache_read_input_tokens ?? null, cache_write_tokens: result?.usage?.cache_creation_input_tokens ?? null, cost_usd: result?.total_cost_usd ?? null, model: Object.keys(result?.modelUsage || {})[0] || null, api_ms: result?.duration_api_ms ?? null }, exitCode: code, mcpServers, raw: stdout, stderr, error };
    },
    available() { return require('./util').onPath(bin) || require('path').isAbsolute(bin); },
    setup: 'Install Claude Code (npm i -g @anthropic-ai/claude-code) and log in once with `claude`. Reads agent/CLAUDE.md (a link to AGENTS.md).',
  };
}
module.exports = { create, userMemoryFiles, buildArgs, toolList, parseStream, mcpConfig, MCP_NAME };
