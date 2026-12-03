'use strict';
// JEV (the owner calls it "Jeff"): a small decision model (TypeSafe AI, typesafe/jev on Cloudflare Workers AI, through the owner's bridge). It is not a chat model:
// it reads a text and answers fixed questions with a probability. Here it is the SECOND OPINION on the routines (lib/runner.js secondOpinion): does this mail
// belong to this routine? Its benchmark on real mail: docs/BENCHMARK-JEV.md.
// The bridge's address and secret are in ~/.config/mesimot/jev.env (JEV_URL / JEV_SECRET), or in the environment. Tests never reach the real one.
const fs = require('fs');
const os = require('os');
const path = require('path');

const MODEL = 'typesafe/jev';
let fake = null; // tests: (state, questions) => answers

function creds() {
  if (process.env.JEV_URL && process.env.JEV_SECRET) return { url: process.env.JEV_URL, secret: process.env.JEV_SECRET };
  if (process.env.NODE_TEST_CONTEXT && !process.env.MESIMOT_JEV_ENV) return null; // a test run without its own file: never the real bridge
  const f = process.env.MESIMOT_JEV_ENV || path.join(os.homedir(), '.config', 'mesimot', 'jev.env');
  try {
    const kv = Object.fromEntries(fs.readFileSync(f, 'utf8').split('\n').map((l) => /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2].replace(/^['"]|['"]$/g, '')]));
    return kv.JEV_URL && kv.JEV_SECRET ? { url: kv.JEV_URL, secret: kv.JEV_SECRET } : null;
  } catch { return null; }
}
const available = () => !!(fake || creds());

// one call: the text ("state") and the questions ({key: {type: 'noul', instructions} | {type: 'choice', instructions, criteria}}); the answers or an error
async function ask(state, questions, { timeoutMs = 60000, tries = 2 } = {}) {
  if (fake) return fake(state, questions);
  const c = creds(); if (!c) throw new Error('jev: not configured');
  let err = null;
  for (let a = 0; a < tries; a++) {
    try {
      const r = await fetch(c.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-secret': c.secret }, body: JSON.stringify({ model: MODEL, state: String(state).slice(0, 24000), questions }), signal: AbortSignal.timeout(timeoutMs) });
      const body = await r.json().catch(() => ({}));
      if (r.ok && body.result && body.result.answers) return body.result.answers;
      err = new Error(`jev: ${r.status} ${JSON.stringify(body).slice(0, 160)}`);
    } catch (e) { err = e; }
    if (a < tries - 1) await new Promise((z) => setTimeout(z, 1500));
  }
  throw err;
}
// the probability of "yes" of a noul answer (null when the answer has none)
const yes = (a) => (a && typeof a.noul === 'number' ? a.noul : null);

module.exports = { ask, yes, available, creds, setFake: (fn) => { fake = fn; }, MODEL };
