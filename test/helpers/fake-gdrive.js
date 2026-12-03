'use strict';
// A fake Google (OAuth token endpoint + Drive REST API v3), in memory, for test/drive-google.test.js. Only what lib/drive-google.js uses; never the network.
// fake.fetch(url, init) answers like fetch. The Drive query language is parsed for the forms the module sends ('X' in parents, trashed = false, mimeType = 'X',
// name = 'X', name contains 'X', fullText contains 'X', and / or / parentheses).
const FOLDER = 'application/vnd.google-apps.folder';

function tokenize(s) {
  const out = []; let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '(' || c === ')' || c === '=') { out.push({ t: c }); i++; continue; }
    if (c === "'") { let v = ''; i++; while (i < s.length && s[i] !== "'") { if (s[i] === '\\') { v += s[i + 1]; i += 2; } else v += s[i++]; } i++; out.push({ t: 'str', v }); continue; }
    let w = ''; while (i < s.length && /[\w.]/.test(s[i])) w += s[i++];
    if (!w) throw new Error('bad query at ' + s.slice(i));
    out.push({ t: 'word', v: w });
  }
  return out;
}
function compile(qs) {
  const tk = tokenize(qs); let p = 0;
  const peek = () => tk[p]; const next = () => tk[p++];
  const word = (v) => peek() && peek().t === 'word' && peek().v === v;
  function orE() { let l = andE(); while (word('or')) { next(); const r = andE(); const a = l; l = (f) => a(f) || r(f); } return l; }
  function andE() { let l = atom(); while (word('and')) { next(); const r = atom(); const a = l; l = (f) => a(f) && r(f); } return l; }
  function atom() {
    const x = next();
    if (x.t === '(') { const e = orE(); if (next().t !== ')') throw new Error('missing )'); return e; }
    if (x.t === 'str' && word('in')) { next(); const w = next(); if (w.v !== 'parents') throw new Error('in what'); return (f) => (f.parents || []).includes(x.v); }
    if (x.t !== 'word') throw new Error('bad atom');
    const op = next(); const val = next(); const v = val.t === 'str' ? val.v : val.v;
    const field = x.v;
    if (op.t === '=') {
      if (field === 'trashed') return (f) => !!f.trashed === (v === 'true');
      if (field === 'mimeType') return (f) => f.mimeType === v;
      if (field === 'name') return (f) => f.name.toLowerCase() === v.toLowerCase(); // Drive's name = is not case-sensitive
      throw new Error('field ' + field);
    }
    if (op.t === 'word' && op.v === 'contains') {
      if (field === 'name') return (f) => f.name.toLowerCase().includes(v.toLowerCase());
      if (field === 'fullText') return (f) => f.name.toLowerCase().includes(v.toLowerCase()) || (f.content ? f.content.toString('utf8') : '').toLowerCase().includes(v.toLowerCase());
    }
    throw new Error('op ' + JSON.stringify(op));
  }
  const e = orE(); if (p !== tk.length) throw new Error('trailing query');
  return e;
}

function createFakeGoogle({ email = 'owner@mail.example', clientId = 'test-client.apps.googleusercontent.com', secret = 'test-secret-123' } = {}) {
  const files = new Map(); let seq = 0; let clock = Date.parse('2026-01-01T00:00:00Z');
  const tick = () => new Date((clock += 1000)).toISOString();
  const tokens = new Map(); // access token -> expiry
  const refreshTokens = new Set(); const calls = []; const sessions = new Map();
  const f = {
    files, calls, sessions, email, clientId, secret, refreshCount: 0, revoked: [], fail: null, leak: null, pageSize: null,
    MY_ROOT: 'myroot',
    add(o) { const id = o.id || `fid${String(++seq).padStart(6, '0')}`; const t = tick(); const r = { id, name: o.name, mimeType: o.mimeType || 'application/octet-stream', parents: o.parents || ['myroot'], trashed: false, createdTime: o.createdTime || t, modifiedTime: t, content: o.content !== undefined ? Buffer.from(o.content) : null, webViewLink: `https://drive.google.com/file/d/${id}/view`, ownedByMe: true }; if (r.mimeType !== FOLDER && r.content) r.size = String(r.content.length); files.set(id, r); return r; },
    folder(name, parent = 'myroot', extra = {}) { return f.add({ name, mimeType: FOLDER, parents: [parent], ...extra }); },
    byName(name) { return [...files.values()].find((x) => x.name === name) || null; },
    expireAccess() { tokens.clear(); },
    revokeAll() { refreshTokens.clear(); tokens.clear(); },
    childrenOf(id) { return [...files.values()].filter((x) => (x.parents || []).includes(id) && !x.trashed); },
    byPath(rootId, rel) { let cur = rootId; let hit = null; for (const part of rel.split('/')) { hit = f.childrenOf(cur).filter((x) => x.name === part).sort((a, b) => a.createdTime.localeCompare(b.createdTime))[0]; if (!hit) return null; cur = hit.id; } return hit; },
  };
  const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...headers } });
  const gerr = (status, reason, message = reason) => json({ error: { code: status, message, errors: [{ reason, message }] } }, status);
  const view = (x, fields) => { const o = { id: x.id, name: x.name, mimeType: x.mimeType, parents: x.parents, trashed: x.trashed, createdTime: x.createdTime, modifiedTime: x.modifiedTime, webViewLink: x.webViewLink }; if (x.size !== undefined) o.size = x.size; if (fields && fields.includes('capabilities')) o.capabilities = { canAddChildren: x.mimeType === FOLDER, canTrash: true, canRename: true, canMoveItemWithinDrive: true }; return o; };
  const bodyText = async (init) => { const b = init.body; if (b === undefined || b === null) return ''; if (typeof b === 'string') return b; return Buffer.from(b).toString('utf8'); };
  const bodyBuf = (init) => { const b = init.body; if (b === undefined || b === null) return Buffer.alloc(0); return Buffer.isBuffer(b) ? b : typeof b === 'string' ? Buffer.from(b) : Buffer.from(b); };

  f.fetch = async (url, init = {}) => {
    const u = new URL(url); const method = (init.method || 'GET').toUpperCase(); const h = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({ method, url: u.origin + u.pathname, query: Object.fromEntries(u.searchParams), headers: h });
    if (f.fail) { const r = f.fail(method, u, init); if (r) return r; }
    // OAuth
    if (u.href.startsWith('https://oauth2.googleapis.com/token')) {
      const form = new URLSearchParams(await bodyText(init));
      if (form.get('client_id') !== clientId || form.get('client_secret') !== secret) return json({ error: 'invalid_client' }, 401);
      if (form.get('grant_type') === 'authorization_code') {
        if (form.get('code') !== 'good-code') return json({ error: 'invalid_grant' }, 400);
        f.lastRedirect = form.get('redirect_uri');
        const at = `at-${++seq}`, rt = `rt-${++seq}`; tokens.set(at, Date.now() + 3600e3); refreshTokens.add(rt);
        return json({ access_token: at, refresh_token: rt, expires_in: 3599, scope: 'https://www.googleapis.com/auth/drive', token_type: 'Bearer' });
      }
      if (form.get('grant_type') === 'refresh_token') {
        f.refreshCount++;
        if (!refreshTokens.has(form.get('refresh_token'))) return json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
        const at = `at-${++seq}`; tokens.set(at, Date.now() + 3600e3); return json({ access_token: at, expires_in: 3599, token_type: 'Bearer' });
      }
      return json({ error: 'unsupported_grant_type' }, 400);
    }
    if (u.href.startsWith('https://oauth2.googleapis.com/revoke')) { f.revoked.push(u.searchParams.get('token')); refreshTokens.delete(u.searchParams.get('token')); return new Response('', { status: 200 }); }
    // upload sessions (no Authorization header needed: the session URI is the credential)
    if (u.origin === 'https://upload.fake') {
      const s = sessions.get(u.pathname); if (!s) return gerr(404, 'notFound');
      if (method === 'DELETE') { sessions.delete(u.pathname); s.cancelled = true; return new Response('', { status: 499 }); }
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(h['content-range'] || ''); if (!m) return gerr(400, 'badRange');
      const chunk = bodyBuf(init); if (+m[1] !== s.got.length || chunk.length !== +m[2] - +m[1] + 1) return gerr(400, 'badRange');
      s.got = Buffer.concat([s.got, chunk]); s.puts++;
      if (s.got.length < s.size) return new Response('', { status: 308, headers: { range: `bytes=0-${s.got.length - 1}` } });
      sessions.delete(u.pathname);
      const r = f.add({ name: s.meta.name, parents: s.meta.parents, mimeType: s.mime, content: s.got }); f.lastUpload = { kind: 'resumable', puts: s.puts, id: r.id };
      return json(view(r), 200);
    }
    // the Drive API needs a live access token
    const auth = String(h.authorization || ''); const tok = auth.replace(/^Bearer /, '');
    if (!tokens.has(tok) || tokens.get(tok) < Date.now()) return gerr(401, 'authError', 'Invalid Credentials');
    const p = u.pathname;
    // Google Sheets v4 (only the calls lib/drive-google.js makes): tab titles, values get / put (A1 ranges on the first tab) and append
    if (u.host === 'sheets.googleapis.com') {
      if (f.sheetsOff) return new Response(JSON.stringify({ error: { code: 403, message: 'Google Sheets API has not been used in project 123 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=123 then retry.', status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }), { status: 403, headers: { 'content-type': 'application/json' } });
      const sm = /^\/v4\/spreadsheets\/([^/:]+)(?:\/values\/(.+?))?(:append|:batchUpdate)?$/.exec(p);
      const x = sm && files.get(decodeURIComponent(sm[1])); if (!x || x.mimeType !== 'application/vnd.google-apps.spreadsheet') return gerr(404, 'notFound', 'Requested entity was not found.');
      x.grid = x.grid || []; f.sheetCalls = (f.sheetCalls || 0) + 1;
      x.tab = x.tab || { sheetId: 0, title: 'Sheet1', rightToLeft: false, gridProperties: { rowCount: 1000, columnCount: 26 } };
      if (sm[3] === ':batchUpdate') { // the direction, the locale, the header row
        const b = JSON.parse(await bodyText(init)); x.batch = (x.batch || []).concat(b.requests);
        for (const q of b.requests) { const sp = q.updateSheetProperties; if (sp && sp.properties.sheetId === 0 && sp.fields === 'rightToLeft') x.tab.rightToLeft = sp.properties.rightToLeft; if (q.updateSpreadsheetProperties) x.locale = q.updateSpreadsheetProperties.properties.locale; }
        return json({ replies: [] });
      }
      if (!sm[2]) return json({ sheets: [{ properties: { ...x.tab } }] });
      const rg = decodeURIComponent(sm[2]); const cell = /([A-Z]+)(\d+)/.exec(rg.split('!').pop()); const col = cell ? cell[1].charCodeAt(0) - 65 : 0; const row0 = cell ? +cell[2] - 1 : 0;
      if (method === 'GET') return json({ range: `Sheet1!A${row0 + 1}:Z`, values: x.grid.slice(row0).map((r) => r.slice(col)) });
      const b = JSON.parse(await bodyText(init)); if (u.searchParams.get('valueInputOption') !== 'USER_ENTERED') return gerr(400, 'badInput', 'valueInputOption');
      if (sm[3]) { const start = x.grid.length; x.grid.push(...b.values.map((r) => [...r])); return json({ updates: { updatedRange: `Sheet1!A${start + 1}:Z${x.grid.length}`, updatedRows: b.values.length } }); }
      b.values.forEach((r, i) => { const row = x.grid[row0 + i] = x.grid[row0 + i] || []; r.forEach((v, j) => { row[col + j] = v; }); });
      return json({ updatedRange: rg, updatedCells: b.values.reduce((n, r) => n + r.length, 0) });
    }
    if (p === '/drive/v3/about') return json({ user: { emailAddress: email, displayName: 'Owner' } });
    if (p === '/drive/v3/files' && method === 'GET') {
      let pred; try { pred = compile(String(u.searchParams.get('q') || 'trashed = false').replace(/'root' in parents/g, "'myroot' in parents")); } catch (e) { return gerr(400, 'invalidQuery', e.message); }
      let list = [...files.values()].filter(pred);
      if (f.leak) for (const l of f.leak) { if ((u.searchParams.get('q') || '').includes(`'${l.parent}' in parents`) && !list.includes(files.get(l.id))) { const x = files.get(l.id); if (x && pred({ ...x, parents: [l.parent] })) list.push(x); } }
      list.sort((a, b) => (u.searchParams.get('orderBy') === 'name' ? a.name.localeCompare(b.name) : a.createdTime.localeCompare(b.createdTime)));
      const size = f.pageSize || +u.searchParams.get('pageSize') || 100; const start = +(u.searchParams.get('pageToken') || 0);
      const page = list.slice(start, start + size);
      return json({ files: page.map((x) => view(x)), ...(start + size < list.length ? { nextPageToken: String(start + size) } : {}) });
    }
    if (p === '/drive/v3/files' && method === 'POST') {
      const b = JSON.parse(await bodyText(init)); const parent = b.parents && b.parents[0];
      if (!files.has(parent) && parent !== 'myroot') return gerr(404, 'notFound');
      return json(view(f.add({ name: b.name, mimeType: b.mimeType, parents: b.parents })));
    }
    let m = /^\/drive\/v3\/files\/([^/]+)(\/export)?$/.exec(p);
    if (m) {
      const x = files.get(decodeURIComponent(m[1])); if (!x) return gerr(404, 'notFound', 'File not found');
      if (m[2]) { if (!x.mimeType.startsWith('application/vnd.google-apps.')) return gerr(403, 'fileNotExportable'); f.lastExport = u.searchParams.get('mimeType'); return new Response(x.content || '', { status: 200 }); }
      if (method === 'GET' && u.searchParams.get('alt') === 'media') return new Response(x.content || Buffer.alloc(0), { status: 200 });
      if (method === 'GET') return json(view(x, u.searchParams.get('fields') || ''));
      if (method === 'PATCH') {
        const b = JSON.parse((await bodyText(init)) || '{}');
        if (u.searchParams.get('addParents')) { const add = u.searchParams.get('addParents'), rem = u.searchParams.get('removeParents'); x.parents = [...x.parents.filter((y) => y !== rem), add]; }
        if (b.name) x.name = b.name; if (b.trashed === true) x.trashed = true; x.modifiedTime = tick();
        return json(view(x));
      }
      if (method === 'DELETE') return gerr(500, 'neverDelete', 'the module must never delete permanently');
    }
    if (p === '/upload/drive/v3/files' && method === 'POST') {
      const type = u.searchParams.get('uploadType');
      if (type === 'multipart') {
        const bnd = /boundary=([^;]+)/.exec(h['content-type'] || '')[1]; const raw = bodyBuf(init);
        const s = raw.toString('latin1'); const parts = s.split(`--${bnd}`).slice(1, -1);
        const metaPart = parts[0].slice(parts[0].indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '');
        const meta = JSON.parse(Buffer.from(metaPart, 'latin1').toString('utf8'));
        const media = parts[1]; const ct = /Content-Type: ([^\r\n]+)/.exec(media)[1]; const data = Buffer.from(media.slice(media.indexOf('\r\n\r\n') + 4).replace(/\r\n$/, ''), 'latin1');
        const r = f.add({ name: meta.name, parents: meta.parents, mimeType: ct, content: data }); f.lastUpload = { kind: 'multipart', id: r.id };
        return json(view(r));
      }
      if (type === 'resumable') {
        const meta = JSON.parse(await bodyText(init)); const id = `/session/${++seq}`;
        sessions.set(id, { meta, mime: h['x-upload-content-type'], size: +h['x-upload-content-length'], got: Buffer.alloc(0), puts: 0 });
        return new Response('', { status: 200, headers: { location: `https://upload.fake${id}` } });
      }
    }
    return gerr(400, 'unknownRequest', `${method} ${p}`);
  };
  return f;
}
module.exports = { createFakeGoogle, compile, FOLDER };
