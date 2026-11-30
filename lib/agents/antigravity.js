'use strict';
// Antigravity CLI (`agy -p`), Google's successor of Gemini CLI (Gemini CLI stopped serving personal Google logins on 2026-06-18; docs/HOW-IT-WORKS.md).
// It reads AGENTS.md (and GEMINI.md, which the instruction renderer leaves out for this adapter, so the rules are not loaded twice), and the
// workspace skills in .agents/skills/<name>/SKILL.md. The run is limited by a per-run settings overlay (`--settings <file>`, never saved):
//   - `agentMode` "" (the `default` mode: edits and commands need an approval) and `toolPermission` "request-review": headless, an action that
//     needs an approval is soft-denied (the run goes on, the refusal is reported in `denied_actions`). So what is not in `permissions.allow` does not run.
//   - allow: `command(<cmd>)` for the allowed commands only, `read_file(<dir>)` for readPaths, `write_file(<dir>)` for writePaths, `mcp(mesimot/*)`.
//   - deny: every command when the shell is off (MCP `only`), our instruction and skill files, the env file with the token, web pages.
//   - the terminal sandbox is OFF: it has no network, and the mesimot CLI talks to 127.0.0.1. Non-workspace access stays off.
// The built-in MCP server goes to <workdir>/.agents/mcp_config.json (the CLI has no per-run MCP option; runs are serial), its tools eager
// (registered as mcp_mesimot_<tool>), and the file is emptied after the run. No secret in it: the server reads the token itself.
// KNOWN GAPS (document, do not hide):
//  - Like Claude Code, the CLI also reads the AGENTS.md / GEMINI.md of the parent folders up to the repository root, and the server account's personal
//    customizations (~/.gemini/GEMINI.md, ~/.gemini/AGENTS.md, ~/.gemini/config/ rules, skills, hooks and MCP servers, ~/.gemini/skills, ~/.agents/skills).
//    There is no switch to turn the personal ones off for one run. Keep that account free of personal agent files.
//  - The permission rules of the account's own settings file are combined with ours; a broad allow rule there widens the run.
//  - A plain `>` redirect after an allowed command is not refused by the CLI (Claude Code's adapter refuses it); `$(...)`, backticks and the like are.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { capture, agentEnv, clip, tmpFile, onPath } = require('./util');

const MCP_NAME = 'mesimot';
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const LOGIN_HELP = 'Antigravity CLI is not signed in: run `agy` once in a terminal on the server and sign in with your own Google account';

// the binary: MESIMOT_AGY_BIN, `agy` on the PATH, or the installer's default place (~/.local/bin/agy, often not on the PATH of a service)
function defaultBin(env = process.env) {
  if (env.MESIMOT_AGY_BIN) return env.MESIMOT_AGY_BIN;
  if (onPath('agy')) return 'agy';
  const local = path.join(os.homedir(), '.local', 'bin', 'agy');
  try { fs.accessSync(local, fs.constants.X_OK); return local; } catch { return 'agy'; }
}

// `rule(path)`: a directory rule without a trailing slash, as the CLI documents them (recursive)
const dir = (p) => String(p).replace(/\/+$/, '') || '/';
function settingsFor({ workdir, allowedCommands = ['mesimot'], readPaths = [], writePaths = [], mcp = null, noShell = false }) {
  const shell = noShell ? [] : allowedCommands;
  const w = workdir ? dir(workdir) : null;
  const allow = [...shell.map((c) => `command(${c})`), ...readPaths.map((p) => `read_file(${dir(p)})`), ...writePaths.map((p) => `write_file(${dir(p)})`), ...(mcp ? [`mcp(${MCP_NAME}/*)`] : [])];
  const deny = [...(shell.length ? [] : ['command(*)']),
    ...(w ? ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.agents', '.gemini'].map((f) => `write_file(${w}/${f})`) : []),
    `read_file(${path.join(os.homedir(), '.config', 'mesimot')})`, 'read_url(*)', 'execute_url(*)'];
  return {
    agentMode: '', toolPermission: 'request-review', enableTerminalSandbox: false, allowNonWorkspaceAccess: false,
    artifactReviewPolicy: 'always-proceed', disableSlashCommands: true, ...(w ? { trustedWorkspaces: [w] } : {}),
    permissions: { allow, ask: [], deny },
  };
}
// <workdir>/.agents/mcp_config.json for this run; `{ mcpServers: {} }` without MCP
function mcpConfig(mcp) {
  if (!mcp) return { mcpServers: {} };
  for (const [k, v] of Object.entries(mcp.env || {})) if (/token|secret|password|key/i.test(k) || (process.env.MESIMOT_TOKEN && String(v) === process.env.MESIMOT_TOKEN)) throw new Error(`the MCP environment must not carry a secret (${k})`);
  const profile = mcp.env?.MESIMOT_MCP_PROFILE;
  let names = [];
  try { const t = require('../mcp/tools'); names = t.TOOLS.filter((x) => !profile || (x.profiles || []).includes(profile)).map((x) => x.name); } catch { /* lazy tools then */ }
  // eager: the tools are registered up front as mcp_mesimot_<tool>; lazy tools would make the model read a schema file outside the workspace first
  return { mcpServers: { [MCP_NAME]: { command: mcp.command, args: mcp.args || [], env: mcp.env || {}, timeoutSeconds: 180, ...(names.length ? { tools: Object.fromEntries(names.map((n) => [n, { eager: true }])) } : {}) } } };
}
// model + effort: a documented slug carries its level (gemini-4-hydrogen-low); an effort from the job table replaces that level, otherwise it goes to --effort
function modelArgs(model, effort) {
  const m = String(model || '').trim(), e = String(effort || '').trim();
  const lv = new RegExp(`-(${LEVELS.join('|')})$`);
  if (m && lv.test(m)) return ['--model', e && LEVELS.includes(e) ? m.replace(lv, `-${e}`) : m];
  return [...(m ? ['--model', m] : []), ...(e ? ['--effort', e] : [])];
}
// a big prompt (over the 128 KB argv limit of the kernel) goes through stdin as one stream-json message; otherwise `-p=<prompt>`
// (attached with `=`: a prompt that starts with `-` would otherwise be read as a flag)
function buildArgs({ prompt, model, effort, timeoutMs, ...opts }, settingsFile) {
  const args = [...(opts.stdin ? ['--input-format', 'stream-json'] : [`-p=${prompt}`]), '--output-format', 'stream-json', '--settings', settingsFile, '--disable-slash-commands', ...modelArgs(model, effort)];
  // the CLI stops a little before our own kill, so its result (with the reason) still arrives
  if (timeoutMs) args.push('--print-timeout', `${Math.max(60, Math.floor(timeoutMs / 1000) - 30)}s`);
  return args;
}
const stdinMessage = (prompt) => JSON.stringify({ event: 'user', message: { content: String(prompt) } }) + '\n';

// the names of the other adapters, so one report counts them all: shell commands as `shell`, MCP tools as mcp__mesimot__<tool>
function toolCall(info, name) {
  const n = info?.name || name || '';
  const p = info?.parameters || {};
  if (n === 'run_command') return { name: 'shell', input: { command: p.CommandLine ?? p.command ?? '' } };
  if (n === 'call_mcp_tool') return { name: `mcp__${p.ServerName || MCP_NAME}__${p.ToolName || ''}`, input: p.Arguments ?? {} };
  const m = /^mcp_(.+?)_(.+)$/.exec(n);
  if (m && m[1] === MCP_NAME) return { name: `mcp__${MCP_NAME}__${m[2]}`, input: p };
  return { name: n, input: p };
}
function parseStream(stdout) {
  let result = null, init = null;
  const steps = new Map();
  for (const line of String(stdout).split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.event === 'init') init = o.init || {};
    if (o.event === 'result') result = o.result || null;
    const s = o.event === 'step_update' ? o.step_update : null;
    if (s && s.step_type === 'tool') steps.set(`${s.conversation_id || ''}:${s.step_index}`, toolCall(s.tool_info, s.tool_name));
  }
  const tools = init?.tools || [];
  const mcpServers = tools.some((t) => String(t).startsWith(`mcp_${MCP_NAME}_`)) ? [{ name: MCP_NAME, status: 'connected' }] : null;
  return { result, init, toolCalls: [...steps.values()], mcpServers };
}

function create({ bin = defaultBin() } = {}) {
  return {
    name: 'antigravity',
    instructionsFile: 'AGENTS.md',
    async run(opts) {
      const settings = tmpFile('settings.json');
      fs.writeFileSync(settings, JSON.stringify(settingsFor(opts)));
      const mcpFile = opts.workdir ? path.join(opts.workdir, '.agents', 'mcp_config.json') : null;
      const writeMcp = (cfg) => { if (!mcpFile) return; fs.mkdirSync(path.dirname(mcpFile), { recursive: true }); fs.writeFileSync(mcpFile, JSON.stringify(cfg, null, 1)); };
      // without MCP an existing file is emptied (a server left from an earlier run must not load); none is created
      try { if (opts.mcp || (mcpFile && fs.existsSync(mcpFile))) writeMcp(mcpConfig(opts.mcp)); } catch (e) { if (/secret/.test(e.message)) throw e; /* no MCP this run */ }
      const big = Buffer.byteLength(String(opts.prompt || '')) > 100000;
      let out;
      try {
        out = await capture(bin, buildArgs({ ...opts, stdin: big }, settings), { ...(big ? { input: stdinMessage(opts.prompt) } : {}), cwd: opts.workdir, env: agentEnv(opts.env), timeoutMs: opts.timeoutMs });
      } finally { if (opts.mcp) try { writeMcp(mcpConfig(null)); } catch { /* best effort */ } }
      const { stdout, stderr, code, timedOut } = out;
      const { result, init, toolCalls, mcpServers } = parseStream(stdout);
      let text = null, error = null;
      const notSignedIn = /authentication (required|failed)|not logged in/i.test(`${result?.error || ''}\n${stderr}`);
      if (result && result.status === 'SUCCESS') text = String(result.response ?? '').replace(/\s+$/, '');
      else if (notSignedIn) error = LOGIN_HELP;
      else if (result) error = result.finished_reason === 'print_timeout' ? 'timed out' : clip(result.error || `status ${result.status}`, 500);
      else error = timedOut ? 'timed out' : `agy exited with code ${code}: ${clip(stderr || stdout, 400)}`;
      const u = result?.usage || {};
      return { text, toolCalls, usage: { turns: toolCalls.length || null, input_tokens: u.input_tokens ?? null, output_tokens: u.output_tokens ?? null, thinking_tokens: u.thinking_tokens ?? null, cache_read_tokens: u.cache_read_tokens ?? null, model: init?.model || null }, exitCode: code, mcpServers, deniedActions: result?.denied_actions || null, raw: stdout, stderr, error };
    },
    available() { return onPath(bin) || (path.isAbsolute(bin) && (() => { try { fs.accessSync(bin, fs.constants.X_OK); return true; } catch { return false; } })()); },
    setup: 'Install the Antigravity CLI (it replaced Gemini CLI): curl -fsSL https://antigravity.google/cli/install.sh | bash, then run `agy` once and sign in with your own Google account. Reads agent/AGENTS.md and the skills in agent/.agents/skills. Gaps: see lib/agents/antigravity.js.',
  };
}
module.exports = { create, buildArgs, parseStream, settingsFor, mcpConfig, modelArgs, toolCall, defaultBin, stdinMessage, MCP_NAME, LOGIN_HELP };
