'use strict';
process.env.MESIMOT_SEMANTIC = '0';
process.env.MESIMOT_NO_BG = '1';
const os = require('os'); const path = require('path'); const fs = require('fs');
process.env.MESIMOT_FILES = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-impm-'));
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const { createKnowledge } = require('../lib/knowledge');
const { createImporter } = require('../lib/importer');

test('a collecting batch inside the quiet period is not released and not picked up by the driver', () => {
  const db = open(':memory:'); const store = createStore(db); const knowledge = createKnowledge(db, store);
  const imp = createImporter({ db, store, knowledge, chat: null });
  const id = db.prepare("INSERT INTO imports (created_at, status, stats) VALUES (?, 'collecting', ?)").run(new Date().toISOString(), JSON.stringify({ source: 'mail', last_part_at: new Date().toISOString() })).lastInsertRowid;
  imp.releaseCollecting(); assert.equal(db.prepare('SELECT status FROM imports WHERE id=?').get(id).status, 'collecting');
  assert.equal(imp.active(), undefined, 'a collecting batch is not picked up by the driver');
});
