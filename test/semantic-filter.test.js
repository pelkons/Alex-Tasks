'use strict';
// A filter (date, kind) on the semantic layer picks the candidates FIRST: a fresh mail that is not among the nearest vectors of the whole base
// is still found by "search since yesterday" (it once was not: the filter ran after the nearest 100). Fake embedder, fictional data.
process.env.MESIMOT_SEMANTIC = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const { createSemantic } = require('../lib/semantic');
const { createSearch } = require('../lib/search');

const fakeEmbed = async (texts) => texts.map((t) => { const v = new Array(384).fill(0); for (const w of String(t).toLowerCase().replace(/^(query|passage): /, '').split(/\s+/).filter(Boolean)) { let h = 0; for (const c of w) h = (h * 31 + c.charCodeAt(0)) >>> 0; v[h % 384] += 1; } const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1; return v.map((x) => x / n); });

test('semantic search with a date filter finds a fresh mail that is far from the top of the whole base', async () => {
  const db = open(':memory:');
  const sem = createSemantic(db, { embedder: fakeEmbed });
  if (!sem.available()) return; // no sqlite-vec on this machine
  const ins = db.prepare('INSERT INTO emails (message_id, from_addr, to_addr, subject, received_at, mail_date, body_text) VALUES (?,?,?,?,?,?,?)');
  // 300 old mails that repeat the question's words exactly: they are the nearest vectors of the whole base
  for (let i = 0; i < 300; i++) ins.run(`old-${i}`, 'a@x.example', 'b@x.example', 'קיר פיר אוורור', '2025-01-01T08:00:00Z', '2025-01-01T08:00:00Z', `קיר פיר אוורור ${i}`);
  // today's mail says it in other words, with only one word in common
  const id = ins.run('new-1', 'owner@x.example', 'dana@n.example', 'לפרק את הקיר', '2026-12-02T16:42:00Z', '2026-12-02T16:33:00Z', 'נשמח לתשובתכם להצעה לפרק את הקיר ולבנות מחדש').lastInsertRowid;
  while (await sem.indexBatch(64)) { /* index all */ }
  const all = await sem.semantic({ q: 'קיר פיר אוורור' });
  assert.ok(!all.some((e) => e.kind === 'email' && e.ref_id === id), 'without a filter it is not among the nearest');
  const r = await sem.semantic({ q: 'קיר פיר אוורור', from: '2026-12-01' });
  assert.deepEqual(r.map((e) => e.ref_id), [id], 'with the date filter the fresh mail is found');
  const h = await createSearch(db).searchHybrid({ q: 'קיר פיר אוורור', from: '2026-12-01', kind: 'email', limit: 5 }, sem);
  assert.equal(h.results[0]?.id, id);
});

test('keyword search: a few full matches do not hide a text with most of the words', () => {
  const db = open(':memory:');
  const ins = db.prepare('INSERT INTO emails (message_id, from_addr, to_addr, subject, received_at, body_text) VALUES (?,?,?,?,?,?)');
  const full = ins.run('m1', 'a@x.example', 'b@x.example', 'פירוק הקיר', '2026-12-02T10:00:00Z', 'פירוק הקיר ליד פיר האוורור').lastInsertRowid;
  const part = ins.run('m2', 'a@x.example', 'b@x.example', 'הקיר', '2026-12-02T11:00:00Z', 'הצעה לפרק את הקיר באזור פיר האוורור').lastInsertRowid;
  const r = createSearch(db).search({ q: 'פירוק הקיר פיר אוורור', limit: 5 });
  assert.equal(r.mode, 'and+or'); assert.deepEqual(r.results.map((x) => x.id), [full, part], 'the full match first, the partial one after it');
});
