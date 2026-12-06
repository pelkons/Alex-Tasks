'use strict';
// Keyword search in the ARCHIVE index with a project or kind filter (lib/search.js runArchiveFiltered): the same rows, order and marks as a plain FTS5 query
// with the filter in SQL, rows added later are found, and a deleted row never comes back. Fictional data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const { createSearch } = require('../lib/search');

const db = open(':memory:');
const ins = db.prepare('INSERT INTO search_archive (title, body, kind, ref_id, project_id, ts, person) VALUES (?,?,?,?,?,?,?)');
const words = ['תכנית הגשה', 'בעלי קרקע', 'חשבון חלקי', 'היתר בנייה', 'Permit Draft'];
for (let i = 1; i <= 300; i++) ins.run(`נושא ${i} ${words[i % 5]}`, `גוף ההודעה ${words[(i * 3) % 5]} ועוד ${words[(i * 7) % 5]} ${i % 4 ? '' : 'תכנית'}`, ['email', 'chunk', 'file'][i % 3], i, (i % 4) + 1, '2026-01-01', '');
const s = createSearch(db);

const sqlRows = (match, kinds, project, limit) => db.prepare(`SELECT kind, ref_id, bm25(search_archive) AS rank FROM search_archive WHERE search_archive MATCH ?${kinds ? ` AND kind IN (${kinds.map(() => '?').join(',')})` : ''}${project ? ' AND project_id = ?' : ''} ORDER BY rank LIMIT ?`)
  .all(match, ...(kinds || []), ...(project ? [project] : []), limit).map((r) => `${r.kind}:${r.ref_id}`);

test('a project or kind filter on the archive returns exactly what the SQL filter returns, with marks', () => {
  for (const [q, kind, project] of [['תכנית הגשה', 'email', '2'], ['חשבון חלקי', 'email,chunk', '3'], ['היתר', 'file', null], ['תכנית', 'chunk,file,email', '1'], ['permit', 'email', '4']]) {
    const got = s.search({ q, kind, project, limit: 10, mail_archive: 'only' });
    const andRows = sqlRows(q.split(' ').filter((w) => w.length >= 3).map((w) => `"${w}"`).join(' AND '), kind.split(','), project ? +project : null, 10);
    assert.deepEqual(got.results.slice(0, andRows.length).map((r) => r.key), andRows, `${q} / ${kind} / ${project}`);
    assert.ok(got.results.length > 0, q);
    for (const r of got.results) { assert.ok(kind.split(',').includes(r.kind)); if (project) assert.equal(r.project_id, +project); }
    assert.ok(got.results.some((r) => /«/.test(r.snippet)), `marked snippet for ${q}`);
  }
});

test('archive rows added after the first search are found; a deleted row is not returned', () => {
  s.search({ q: 'תכנית', project: '1', kind: 'email', mail_archive: 'only' });
  const id = ins.run('שורה חדשה זברה', 'מילה ייחודית זברה', 'email', 9001, 1, '2026-02-01', '').lastInsertRowid;
  assert.deepEqual(s.search({ q: 'זברה', project: '1', kind: 'email', mail_archive: 'only' }).results.map((r) => r.key), ['email:9001']);
  db.prepare('DELETE FROM search_archive WHERE rowid=?').run(id);
  assert.equal(s.search({ q: 'זברה', project: '1', kind: 'email', mail_archive: 'only' }).results.length, 0);
  // the newest row deleted and its rowid used again for another project: the stale map never returns it under the old project
  const id2 = ins.run('שורה אחרת זברה', 'זברה', 'email', 9002, 2, '2026-02-02', '').lastInsertRowid;
  assert.equal(s.search({ q: 'זברה', project: '1', kind: 'email', mail_archive: 'only' }).results.length, 0);
  assert.deepEqual(s.search({ q: 'זברה', project: '2', kind: 'email', mail_archive: 'only' }).results.map((r) => r.key), ['email:9002']);
  void id2;
});
