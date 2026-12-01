#!/usr/bin/env node
'use strict';
// The developer's inbox: the owner's "לקלוד" reports from the chat. Reads through the local API with the CLI token.
//   node scripts/dev-inbox.js            open reports (JSON)
//   node scripts/dev-inbox.js done ID [note]
const fs = require('fs');
const path = require('path');
const envFile = path.join(process.env.HOME, '.config/mesimot/env');
const env = Object.fromEntries((fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '').split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^['"]|['"]$/g, '')]; }));
const token = process.env.MESIMOT_TOKEN || env.MESIMOT_TOKEN;
const BASE = process.env.MESIMOT_URL || 'http://127.0.0.1:8110';
const call = async (method, url, body) => {
  const r = await fetch(BASE + url, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); return j;
};
(async () => {
  const [cmd, id, ...note] = process.argv.slice(2);
  if (cmd === 'done') console.log(JSON.stringify(await call('POST', `/api/dev-reports/${+id}/done`, { note: note.join(' ') })));
  else console.log(JSON.stringify(await call('GET', '/api/dev-reports'), null, 1));
})().catch((e) => { console.error(String(e.message || e)); process.exit(1); });
