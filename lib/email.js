'use strict';
// Shared mail helpers: store one full message as an `emails` row (ingestMessage; fixtures, scripts and tests build mail with it)
// and create contacts for the addresses seen in a thread (ensureContacts; the importer, the protocols and the file pipeline).
// Mail reaches the system only through Alex Link (lib/ingest.js) and the owner's files (lib/importer.js); the system has no mailbox of its own.
const { now } = require('./db');
const { parseForwarded, threadFromHeaders } = require('./forward');
const { setKeys } = require('./threads');

function stripHtml(h) {
  return String(h || '').replace(/<(br|\/p|\/div|\/tr|\/li|\/h\d)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n');
}

// every address seen in a thread that no known person owns becomes a contact (with the address)
function ensureContacts(db, store, participants) {
  const known = new Set();
  for (const p of db.prepare('SELECT emails FROM people').all()) for (const e of JSON.parse(p.emails || '[]')) known.add(String(e).toLowerCase());
  const made = [];
  const bestName = {};
  for (const x of participants || []) { const em = (x.email || '').toLowerCase(); if (em && x.name && !bestName[em]) bestName[em] = x.name.replace(/[>\u200e\u200f]/g, '').trim(); }
  for (const x of participants || []) {
    const em = (x.email || '').toLowerCase();
    if (!em || known.has(em)) continue;
    known.add(em);
    const name = bestName[em] || em.split('@')[0];
    // the same person with another address: add the address to him instead of creating a duplicate
    const same = bestName[em] && store.listPeople().find((p) => p.role !== 'assistant' && [p.name_he, p.name_en].filter(Boolean).some((n) => n.toLowerCase() === name.toLowerCase()));
    if (same) { store.updatePerson(store.assistantId(), same.id, { emails: [...same.emails, em] }); continue; }
    made.push(store.createPerson(store.assistantId(), { name, role: 'contact', emails: [em] }));
  }
  return made;
}

// store one full message; returns the new email id (or the existing one)
function ingestMessage(db, store, msg) {
  const existing = db.prepare('SELECT id FROM emails WHERE message_id=?').get(msg.message_id);
  if (existing) return { id: existing.id, created: false };
  const body = msg.text && msg.text.trim() ? msg.text : stripHtml(msg.html || msg.extracted_html || '');
  const parsed = parseForwarded(body, msg.subject);
  const atts = (msg.attachments || []).map((a) => ({ filename: a.filename, content_type: a.content_type, size: a.size, attachment_id: a.attachment_id }));
  const t = now();
  const toList = Array.isArray(msg.to) ? msg.to : (msg.to ? [msg.to] : []);
  const meta = parsed.forwarded ? { thread: parsed.thread, participants: parsed.participants }
    : threadFromHeaders({ from: msg.from, to: toList, cc: Array.isArray(msg.cc) ? msg.cc : [], date: msg.timestamp || msg.created_at || t, subject: msg.subject });
  const id = db.transaction(() => {
    const id = db.prepare(`INSERT INTO emails (message_id, from_addr, to_addr, subject, received_at, body_text, forwarded_from, attachments, forwarded_date, original_subject, labels, participants, thread)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      msg.message_id, msg.from || null, Array.isArray(msg.to) ? msg.to.join(', ') : (msg.to || null), msg.subject || null,
      msg.timestamp || msg.created_at || t, body,
      parsed.forwarded ? parsed.from : (msg.from || null),
      JSON.stringify(atts), parsed.forwarded ? parsed.date : (msg.timestamp || t), parsed.subject || null, JSON.stringify(msg.labels || []),
      JSON.stringify(meta.participants), JSON.stringify(meta.thread),
    ).lastInsertRowid;
    store.logEvent(null, 'email', id, 'received', 'subject', null, msg.subject || '');
    return id;
  })();
  setKeys(db, id);
  ensureContacts(db, store, meta.participants);
  require('./signatures').enqueueMail(db, id);
  return { id, created: true, parsed };
}

module.exports = { ensureContacts, ingestMessage, stripHtml };
