'use strict';
// Agent adapter layer. One interface for every brain:
// Each adapter only invokes the official CLI binary with the user's OWN existing login. Nothing here reads, proxies or stores credentials.
//   agent.run({ prompt, workdir, allowedCommands, readPaths, writePaths, model, timeoutMs }) -> { text, toolCalls, usage, exitCode, raw, stderr, error }
// The provider is chosen by env MESIMOT_AGENT (claude-code | codex | antigravity) and MESIMOT_AGENT_MODEL, or in Settings (stored in the database).
// `gemini` (Gemini CLI, replaced by Antigravity CLI in 2026) is still accepted: it means Antigravity CLI when `agy` is installed, and the old
// Gemini CLI only when `agy` is not installed but `gemini` is (Gemini CLI still serves paid API keys and Code Assist Standard/Enterprise licenses).
const ADAPTERS = {
  'claude-code': () => require('./claude-code'),
  codex: () => require('./codex'),
  antigravity: () => require('./antigravity'),
  gemini: () => require('./gemini'),
};
// what Settings offers; KNOWN = what a stored setting or MESIMOT_AGENT may say
const NAMES = ['claude-code', 'codex', 'antigravity'];
const KNOWN = Object.keys(ADAPTERS);
const LABELS = { 'claude-code': 'Claude Code', codex: 'OpenAI Codex CLI', antigravity: 'Antigravity CLI (לשעבר Gemini CLI)', gemini: 'Gemini CLI (ישן)' };

function createAgent(name = 'claude-code', opts = {}) {
  if (!ADAPTERS[name]) throw new Error(`unknown agent "${name}". Choose one of: ${NAMES.join(', ')}`);
  return ADAPTERS[name]().create(opts);
}
const installed = (n) => { try { return !!createAgent(n).available(); } catch { return false; } };
// the old name: Antigravity CLI, unless only the old Gemini CLI is installed
function resolveName(name, has = installed) {
  if (name !== 'gemini') return name;
  return !has('antigravity') && has('gemini') ? 'gemini' : 'antigravity';
}
// what is configured: the database setting wins over the environment. `requested` is set when an alias was resolved.
function configured(db, env = process.env, { has = installed } = {}) {
  const get = (k) => { try { return db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || ''; } catch { return ''; } };
  const rawEnv = env.MESIMOT_AGENT;
  const stored = get('agent_provider');
  const raw = (KNOWN.includes(stored) ? stored : '') || (KNOWN.includes(rawEnv) ? rawEnv : 'claude-code');
  const name = resolveName(raw, has);
  let model = get('agent_model') || env.MESIMOT_AGENT_MODEL || '';
  // a model picked for the old Gemini CLI (gemini-2.5-pro and the like) does not exist in Antigravity CLI: its own default is used instead
  if (name === 'antigravity' && raw === 'gemini' && model && !/neon|carbon|argon|hydrogen|orchestrator|-(low|medium|high|xhigh|max)$/i.test(model)) model = '';
  return { name, model, ...(name !== raw ? { requested: raw } : {}) };
}
function describe(db, env = process.env, opts = {}) {
  const c = configured(db, env, opts);
  const models = require('./models');
  const mcp = require('../mcp/mode');
  const shown = NAMES.includes(c.name) ? NAMES : [...NAMES, c.name]; // the old Gemini CLI is shown only while it is the one in use
  return { ...c, mcp: { ...mcp.getSwitch(db, env), options: mcp.VALUES.map((v) => ({ value: v, label: mcp.LABELS[v] })) }, models: models.table({ adapter: c.name, db, config: require('../config').get() }), jobs: models.JOBS, options: shown.map((n) => { const a = createAgent(n); return { name: n, label: LABELS[n], ready: !!a.available(), setup: a.setup }; }) };
}
module.exports = { createAgent, configured, describe, resolveName, NAMES, KNOWN, LABELS };
