'use strict';
process.env.MESIMOT_SEMANTIC = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAgent, configured, describe, resolveName, NAMES, KNOWN } = require('../lib/agents');
const { open } = require('../lib/db');

const fx = (n) => path.join(__dirname, 'fixtures', n);
const tmp = (n) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-ag-')), n);
const base = { prompt: 'שלום', workdir: process.cwd(), allowedCommands: ['mesimot'], readPaths: ['/x/agent', '/x/files'], writePaths: ['/x/agent/memory', '/x/agent/tmp'], timeoutMs: 20000 };

test('claude-code: the allow and deny lists are built from the generic options, and the stream is parsed into the common result', async () => {
  const argsFile = tmp('args');
  const a = createAgent('claude-code', { bin: fx('fake-claude-args.sh') });
  const r = await a.run({ ...base, model: 'sonnet', env: { FAKE_ARGS_FILE: argsFile } });
  assert.equal(r.text, 'סיימתי'); assert.equal(r.error, null); assert.equal(r.usage.turns, 3); assert.equal(r.usage.input_tokens, 9);
  assert.deepEqual(r.toolCalls, [{ name: 'Bash', input: { command: 'mesimot task list' } }]);
  const args = fs.readFileSync(argsFile, 'utf8');
  for (const want of ['Bash(mesimot:*)', 'Read(//x/agent/**)', 'Edit(//x/agent/memory/**)', 'Write(//x/agent/tmp/**)', '--permission-mode dontAsk', '--model sonnet', 'Bash(*>*)']) assert.ok(args.includes(want), want);
});

test('codex: workspace-write sandbox in the working directory, no approvals, the last message wins, usage and commands parsed', async () => {
  const argsFile = tmp('args');
  const a = createAgent('codex', { bin: fx('fake-codex.sh') });
  const r = await a.run({ ...base, model: 'gpt-5', env: { FAKE_ARGS_FILE: argsFile } });
  assert.equal(r.text, 'סיכום סופי'); assert.equal(r.error, null);
  assert.deepEqual(r.toolCalls, [{ name: 'shell', input: { command: 'mesimot task list' } }]);
  assert.equal(r.usage.output_tokens, 5);
  const args = fs.readFileSync(argsFile, 'utf8');
  for (const want of ['exec', '--json', '--sandbox workspace-write', `--cd ${process.cwd()}`, 'approval_policy="never"', '-m gpt-5', '--add-dir /x/agent/memory']) assert.ok(args.includes(want), want);
  assert.ok(args.trim().endsWith('שלום'));
});

test('gemini (the old Gemini CLI): a per-run settings file limits the core tools to the mesimot command and file tools; the JSON answer is parsed', async () => {
  const argsFile = tmp('args'), settings = tmp('settings.json');
  const a = createAgent('gemini', { bin: fx('fake-gemini.sh') });
  const r = await a.run({ ...base, model: 'gemini-2.5-pro', env: { FAKE_ARGS_FILE: argsFile, FAKE_SETTINGS_COPY: settings } });
  assert.equal(r.text, 'תשובה מג׳מיני'); assert.equal(r.usage.input_tokens, 20); assert.equal(r.toolCalls.length, 2);
  const cfg = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.ok(cfg.tools.core.includes('run_shell_command(mesimot)')); assert.ok(!cfg.tools.core.some((t) => /^run_shell_command$/.test(t)), 'no unrestricted shell');
  const args = fs.readFileSync(argsFile, 'utf8');
  for (const want of ['-p שלום', '--approval-mode yolo', '--output-format json', '-m gemini-2.5-pro']) assert.ok(args.includes(want), want);
});

test('a missing binary or a failing CLI becomes an error result, never an exception', async () => {
  for (const n of ['claude-code', 'codex', 'antigravity', 'gemini']) {
    const r = await createAgent(n, { bin: '/nonexistent/binary' }).run({ ...base, timeoutMs: 5000 });
    assert.ok(r.error && r.text === null, n);
  }
});

test('the provider is chosen by the database setting first, then the environment; the list shows what is installed', () => {
  const db = open(':memory:');
  const has = (n) => n === 'antigravity'; // as on a server with agy installed (the real PATH must not decide the test)
  assert.deepEqual(configured(db, {}, { has }), { name: 'claude-code', model: '' });
  assert.deepEqual(configured(db, { MESIMOT_AGENT: 'codex', MESIMOT_AGENT_MODEL: 'gpt-5' }, { has }), { name: 'codex', model: 'gpt-5' });
  assert.equal(configured(db, { MESIMOT_AGENT: 'nonsense' }, { has }).name, 'claude-code');
  db.prepare("INSERT INTO settings (key,value) VALUES ('agent_provider','antigravity'), ('agent_model','gemini-4-neon-medium')").run();
  assert.deepEqual(configured(db, { MESIMOT_AGENT: 'codex' }, { has }), { name: 'antigravity', model: 'gemini-4-neon-medium' });
  const d = describe(db, {}, { has });
  assert.deepEqual(d.options.map((o) => o.name), NAMES);
  assert.deepEqual(NAMES, ['claude-code', 'codex', 'antigravity']);
  assert.deepEqual(KNOWN, ['claude-code', 'codex', 'antigravity', 'gemini']);
  db.prepare("UPDATE settings SET value='bogus' WHERE key='agent_provider'").run();
  assert.equal(configured(db, { MESIMOT_AGENT: 'codex' }, { has }).name, 'codex', 'an unknown stored value falls back to the environment');
  assert.throws(() => createAgent('api'), /unknown agent/);
});

test('the old name `gemini` (a stored setting or MESIMOT_AGENT) keeps working: Antigravity CLI, or the old Gemini CLI when only that is installed', () => {
  const only = (...names) => (n) => names.includes(n);
  assert.equal(resolveName('gemini', only('antigravity', 'gemini')), 'antigravity');
  assert.equal(resolveName('gemini', only('antigravity')), 'antigravity');
  assert.equal(resolveName('gemini', only('gemini')), 'gemini');
  assert.equal(resolveName('gemini', only()), 'antigravity', 'nothing installed: the setup help points to the new CLI');
  assert.equal(resolveName('codex', only()), 'codex');
  const db = open(':memory:');
  db.prepare("INSERT INTO settings (key,value) VALUES ('agent_provider','gemini'), ('agent_model','gemini-2.5-flash')").run();
  assert.deepEqual(configured(db, {}, { has: only('antigravity', 'gemini') }), { name: 'antigravity', model: '', requested: 'gemini' }, 'an old Gemini CLI model is dropped');
  assert.deepEqual(configured(db, {}, { has: only('gemini') }), { name: 'gemini', model: 'gemini-2.5-flash' });
  db.prepare("UPDATE settings SET value='gemini-4-hydrogen-high' WHERE key='agent_model'").run();
  assert.equal(configured(db, {}, { has: only('antigravity') }).model, 'gemini-4-hydrogen-high', 'an Antigravity model is kept');
  assert.deepEqual(configured(open(':memory:'), { MESIMOT_AGENT: 'gemini' }, { has: only('antigravity') }), { name: 'antigravity', model: '', requested: 'gemini' });
  // the old CLI is offered in the list only while it is the one in use
  assert.deepEqual(describe(db, {}, { has: only('gemini') }).options.map((o) => o.name), [...NAMES, 'gemini']);
  assert.equal(createAgent('gemini').name, 'gemini', 'createAgent itself does not resolve');
});

test('antigravity: a per-run settings overlay allows only the mesimot command, the given folders and the mesimot MCP server; the stream is parsed', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-agy-'));
  const argsFile = tmp('args'), settings = tmp('settings.json'), mcpCopy = tmp('mcp.json');
  const a = createAgent('antigravity', { bin: fx('fake-agy.sh') });
  assert.equal(a.instructionsFile, 'AGENTS.md');
  const mcp = { command: process.execPath, args: ['/x/bin/mesimot-mcp'], env: { MESIMOT_MCP_PROFILE: 'full', MESIMOT_DB: '/x/db' } };
  const r = await a.run({ ...base, workdir: work, model: 'gemini-4-hydrogen-medium', effort: 'low', mcp, env: { FAKE_ARGS_FILE: argsFile, FAKE_SETTINGS_COPY: settings, FAKE_MCP_COPY: mcpCopy } });
  assert.equal(r.error, null); assert.equal(r.text, 'סיימתי');
  assert.deepEqual(r.toolCalls, [{ name: 'shell', input: { command: 'mesimot task list' } }, { name: 'mcp__mesimot__task_list', input: { open: true } }]);
  assert.equal(r.usage.input_tokens, 10418); assert.equal(r.usage.output_tokens, 589); assert.equal(r.usage.thinking_tokens, 551); assert.equal(r.usage.model, 'gemini-4-hydrogen-low');
  assert.deepEqual(r.mcpServers, [{ name: 'mesimot', status: 'connected' }]); assert.deepEqual(r.deniedActions, ['command(ls)']);
  const args = fs.readFileSync(argsFile, 'utf8').split('\n');
  assert.equal(args[0], '-p=שלום');
  for (const want of ['--output-format', 'stream-json', '--disable-slash-commands', 'gemini-4-hydrogen-low']) assert.ok(args.includes(want), want);
  assert.ok(!args.includes('--dangerously-skip-permissions') && !args.includes('--sandbox'));
  assert.equal(args[args.indexOf('--print-timeout') + 1], '60s');
  const cfg = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.equal(cfg.agentMode, ''); assert.equal(cfg.toolPermission, 'request-review'); assert.equal(cfg.allowNonWorkspaceAccess, false);
  for (const want of ['command(mesimot)', 'read_file(/x/agent)', 'write_file(/x/agent/memory)', 'mcp(mesimot/*)']) assert.ok(cfg.permissions.allow.includes(want), want);
  for (const want of [`write_file(${work}/AGENTS.md)`, `write_file(${work}/.agents)`, 'read_url(*)', `read_file(${path.join(os.homedir(), '.config', 'mesimot')})`]) assert.ok(cfg.permissions.deny.includes(want), want);
  assert.ok(!cfg.permissions.allow.some((x) => /^command\(\*?\)$/.test(x)), 'no unrestricted shell');
  const m = JSON.parse(fs.readFileSync(mcpCopy, 'utf8')).mcpServers.mesimot;
  assert.equal(m.command, process.execPath); assert.equal(m.env.MESIMOT_MCP_PROFILE, 'full'); assert.ok(m.tools.task_list?.eager, 'the tools are registered up front');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(work, '.agents', 'mcp_config.json'), 'utf8')), { mcpServers: {} }, 'emptied after the run');
});

test('antigravity: no shell under MCP only, secrets refused in the MCP config, model and effort, a big prompt through stdin, the not-signed-in error', async () => {
  const ag = require('../lib/agents/antigravity');
  const only = ag.settingsFor({ workdir: '/w', mcp: {}, noShell: true });
  assert.ok(only.permissions.deny.includes('command(*)')); assert.ok(!only.permissions.allow.some((x) => x.startsWith('command(')));
  assert.throws(() => ag.mcpConfig({ command: 'x', env: { MESIMOT_TOKEN: 'abc' } }), /secret/);
  assert.deepEqual(ag.modelArgs('gemini-4-neon-medium', 'high'), ['--model', 'gemini-4-neon-high']);
  assert.deepEqual(ag.modelArgs('gemini-4-neon-medium', ''), ['--model', 'gemini-4-neon-medium']);
  assert.deepEqual(ag.modelArgs('Gemini 4 Neon', 'low'), ['--model', 'Gemini 4 Neon', '--effort', 'low']);
  assert.deepEqual(ag.modelArgs('', ''), []);
  assert.deepEqual(ag.buildArgs({ prompt: '-x', timeoutMs: 600000 }, '/s.json'), ['-p=-x', '--output-format', 'stream-json', '--settings', '/s.json', '--disable-slash-commands', '--print-timeout', '570s']);
  assert.deepEqual(ag.toolCall({ name: 'call_mcp_tool', parameters: { ServerName: 'mesimot', ToolName: 'task_add', Arguments: { title: 't' } } }), { name: 'mcp__mesimot__task_add', input: { title: 't' } });
  const a = ag.create({ bin: fx('fake-agy.sh') });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-agy-'));
  const argsFile = tmp('args'), stdinCopy = tmp('stdin');
  const big = 'א'.repeat(60000); // 120 KB: over the argv limit of one argument
  const r = await a.run({ ...base, workdir: work, prompt: big, env: { FAKE_ARGS_FILE: argsFile, FAKE_STDIN_COPY: stdinCopy } });
  assert.equal(r.error, null);
  const args = fs.readFileSync(argsFile, 'utf8').split('\n');
  assert.ok(args.includes('--input-format') && !args.some((x) => x.startsWith('-p=')));
  assert.equal(JSON.parse(fs.readFileSync(stdinCopy, 'utf8')).message.content, big);
  const auth = await a.run({ ...base, workdir: work, env: { FAKE_ARGS_FILE: argsFile, FAKE_AGY_MODE: 'auth' } });
  assert.equal(auth.text, null); assert.equal(auth.error, ag.LOGIN_HELP); assert.equal(auth.exitCode, 1);
});

test('antigravity: the instruction files are AGENTS.md only (GEMINI.md would load the same rules twice); the skills stay in .agents/skills', () => {
  const agentdoc = require('../lib/agentdoc');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-agy-doc-'));
  const cfg = require('./fixtures/config.json');
  agentdoc.install(dir, { adapter: 'antigravity', mode: 'mcp', cfg });
  assert.ok(fs.existsSync(path.join(dir, 'AGENTS.md')) && !fs.existsSync(path.join(dir, 'GEMINI.md')));
  agentdoc.sync(dir, 'gemini', 'cli', { cfg });
  assert.ok(fs.existsSync(path.join(dir, 'GEMINI.md')), 'the old Gemini CLI gets it back');
});

test('license hygiene: the adapters only invoke the official CLI; no credentials, tokens, API keys or vendor endpoints in our code', () => {
  const dir = path.join(__dirname, '..', 'lib', 'agents');
  for (const f of fs.readdirSync(dir)) {
    let src = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\/\/.*$/gm, '');
    // the ONE exception: the owner's own long-lived token, made by him with the official `claude setup-token` (the vendor's way for unattended jobs), is handed to the
    // official CLI in its documented variable CLAUDE_CODE_OAUTH_TOKEN. Only util.js may name it; nothing else about credentials is allowed anywhere.
    if (f === 'util.js') src = src.replace(/CLAUDE_CODE_OAUTH_TOKEN/g, '');
    assert.ok(!/API_KEY|ANTHROPIC_|OPENAI_|api\.anthropic|api\.openai|googleapis|oauth|\.credentials|\.claude\/|\.codex\/|\.gemini\/oauth/i.test(src), `${f} touches credentials or vendor endpoints`);
  }
});

test('model routing: built-in sonnet/medium, config and Settings overrides per job, the env benchmark override wins; recorded on the run', () => {
  const models = require('../lib/agents/models');
  const db = open(':memory:');
  const none = { agent_models: {} };
  assert.deepEqual(models.resolve({ adapter: 'claude-code', job: 'chat', db, config: none, env: {} }), { model: 'sonnet', effort: 'medium', fallback: '' });
  const cfg = { agent_models: { 'claude-code': { jobs: { pulse: { model: 'haiku', effort: 'low', fallback: 'sonnet' } } } } };
  assert.deepEqual(models.resolve({ adapter: 'claude-code', job: 'pulse', db, config: cfg, env: {} }), { model: 'haiku', effort: 'low', fallback: 'sonnet' });
  assert.equal(models.resolve({ adapter: 'claude-code', job: 'batch', db, config: cfg, env: {} }).model, 'sonnet');
  models.saveOverrides(db, 'claude-code', { jobs: { names: { model: 'haiku', effort: 'low' }, batch: { model: 'sonnet', effort: 'medium' } } });
  assert.equal(models.resolve({ adapter: 'claude-code', job: 'names', db, config: none, env: {} }).model, 'haiku');
  assert.ok(!JSON.parse(db.prepare("SELECT value FROM settings WHERE key='agent_models'").get().value)['claude-code'].jobs.batch, 'a value equal to the default is not an override');
  assert.equal(models.resolve({ adapter: 'claude-code', job: 'names', db, config: none, env: { MESIMOT_JOB_MODELS: 'names=opus:high' } }).model, 'opus');
  assert.deepEqual(models.resolve({ adapter: 'codex', job: 'chat', db, config: none, env: {} }), { model: '', effort: '', fallback: '' });
  const t = models.table({ adapter: 'claude-code', db, config: none });
  assert.ok(t.find((x) => x.job === 'pulse') && t.find((x) => x.job === 'names').model === 'haiku');
});

test('the adapters pass effort and fallback model to their CLIs', () => {
  const cc = require('../lib/agents/claude-code').buildArgs({ prompt: 'x', model: 'haiku', effort: 'low', fallbackModel: 'sonnet' });
  assert.ok(cc.join(' ').includes('--model haiku --effort low --fallback-model sonnet'));
  const cx = require('../lib/agents/codex').buildArgs({ prompt: 'x', workdir: '/w', model: 'gpt-5', effort: 'low' }, '/tmp/l');
  assert.ok(cx.join(' ').includes('model_reasoning_effort="low"'));
});

test('the long-lived Claude token: read from its file (mode 600 file, sk-ant- format), an explicit CLAUDE_CODE_OAUTH_TOKEN wins, garbage is ignored', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const util = require('../lib/agents/util');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-tok-')); const f = path.join(d, 'claude-token');
  const saved = { file: process.env.MESIMOT_CLAUDE_TOKEN_FILE, tok: process.env.CLAUDE_CODE_OAUTH_TOKEN };
  try {
    process.env.MESIMOT_CLAUDE_TOKEN_FILE = f; delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    assert.deepEqual(util.claudeTokenEnv(), {}, 'no file: nothing');
    fs.writeFileSync(f, 'sk-ant-oat01-' + 'x'.repeat(80) + '\n', { mode: 0o600 });
    assert.equal(util.claudeTokenEnv().CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-' + 'x'.repeat(80));
    assert.deepEqual(util.claudeTokenEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'already' }), {}, 'an explicit token wins');
    fs.writeFileSync(f, 'not a token');
    assert.deepEqual(util.claudeTokenEnv(), {}, 'garbage is ignored');
  } finally {
    if (saved.file === undefined) delete process.env.MESIMOT_CLAUDE_TOKEN_FILE; else process.env.MESIMOT_CLAUDE_TOKEN_FILE = saved.file;
    if (saved.tok !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = saved.tok;
    fs.rmSync(d, { recursive: true, force: true });
  }
});
