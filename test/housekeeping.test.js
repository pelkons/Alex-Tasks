'use strict';
process.env.MESIMOT_SEMANTIC = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const { createHousekeeping } = require('../lib/housekeeping');

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-hk-'));
  const dirs = { data: path.join(tmp, 'data'), files: path.join(tmp, 'files'), backups: path.join(tmp, 'backups'), models: path.join(tmp, 'models'), runs: path.join(tmp, 'data', 'runs'), agentTmp: path.join(tmp, 'agent-tmp'), voice: path.join(tmp, 'files', 'voice') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  const db = open(':memory:');
  const store = createStore(db);
  const hk = createHousekeeping(db, store, { dirs });
  return { db, hk, dirs, tmp };
}

test('rotation: run logs after 30 days, agent tmp after a day, voice after 90 days; files are never deleted; hashes are backfilled', async () => {
  const { hk, dirs, db } = setup();
  const age = (p, days) => { const t = new Date(Date.now() - days * 86400000); fs.utimesSync(p, t, t); };
  const mk = (p, days) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); age(p, days); return p; };
  const oldRun = mk(path.join(dirs.runs, '1.prompt.txt'), 40), newRun = mk(path.join(dirs.runs, '9.prompt.txt'), 2);
  const oldTmp = mk(path.join(dirs.agentTmp, 'apply.json'), 3), newTmp = mk(path.join(dirs.agentTmp, 'now.json'), 0);
  const oldVoice = mk(path.join(dirs.voice, '1.oga'), 100), newVoice = mk(path.join(dirs.voice, '2.oga'), 10);
  const oldFile = mk(path.join(dirs.files, '2020', '01', '1-old.pdf'), 900);
  db.prepare("INSERT INTO files (original_name, path, source, created_at) VALUES ('old.pdf',?,'web','2020-01-01')").run(oldFile);
  hk.rotate();
  assert.ok(!fs.existsSync(oldRun) && fs.existsSync(newRun));
  assert.ok(!fs.existsSync(oldTmp) && fs.existsSync(newTmp));
  assert.ok(!fs.existsSync(oldVoice) && fs.existsSync(newVoice));
  assert.ok(fs.existsSync(oldFile), 'archived files are never deleted');
  assert.equal(hk.backfillHashes(), 1);
  assert.ok(db.prepare('SELECT sha256 FROM files').get().sha256);
  const m = hk.maintainDb();
  assert.equal(m.vacuumed, true);
  assert.equal(hk.maintainDb().vacuumed, false, 'vacuum runs weekly');
});

test('disk warning and the weekly archive report go to attention', () => {
  const { hk, db, dirs } = setup();
  fs.writeFileSync(path.join(dirs.files, 'a.bin'), Buffer.alloc(2048));
  const rep = hk.weeklyFilesReport();
  assert.equal(rep.size, 2048);
  assert.equal(hk.weeklyFilesReport(), null, 'only once a week');
  assert.ok(db.prepare("SELECT 1 FROM attention WHERE text LIKE 'ארכיון הקבצים%'").get());
  const st = hk.storage();
  assert.ok(st.files >= 2048 && st.disk_total > 0);
});
