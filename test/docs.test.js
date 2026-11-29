'use strict';
// The documentation must not lie about files and commands: links point to files that exist, every `mesimot <command>` is a command of bin/mesimot,
// every scripts/ and deploy/ path that a document mentions exists.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const docs = ['README.md', 'README.he.md', 'AGENTS.md', ...fs.readdirSync(path.join(root, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
// commands in code blocks are checked too. Only the plan documents are exempt from the command and path checks (they describe the future).
const PLANS = new Set(fs.readdirSync(path.join(root, 'docs')).filter((f) => /-PLAN\.md$/.test(f)).map((f) => `docs/${f}`)); // plans name files that do not exist yet

test('every relative link points to an existing file', () => {
  const bad = [];
  for (const f of docs) {
    for (const m of read(f).matchAll(/\]\(([^)\s]+)\)/g)) {
      const href = m[1].split('#')[0];
      if (!href || /^[a-z]+:/i.test(href) || href.startsWith('mailto:')) continue;
      if (!fs.existsSync(path.resolve(root, path.dirname(f), href))) bad.push(`${f}: ${m[1]}`);
    }
  }
  assert.deepStrictEqual(bad, []);
});

test('every #anchor of a link to a document exists as a heading', () => {
  const slug = (h) => h.trim().toLowerCase().replace(/[`*_]/g, '').replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');
  const bad = [];
  for (const f of docs) {
    for (const m of read(f).matchAll(/\]\(([^)\s#]*)#([^)\s]+)\)/g)) {
      const target = m[1] ? path.resolve(root, path.dirname(f), m[1]) : path.join(root, f);
      if (!fs.existsSync(target) || !target.endsWith('.md')) continue;
      const slugs = [...fs.readFileSync(target, 'utf8').matchAll(/^#{1,6}\s+(.*)$/gm)].map((x) => slug(x[1]));
      if (!slugs.includes(decodeURIComponent(m[2]))) bad.push(`${f}: ${m[1]}#${m[2]}`);
    }
  }
  assert.deepStrictEqual(bad, []);
});

test('every `mesimot <command>` mentioned exists in bin/mesimot', () => {
  const src = read('bin/mesimot');
  const cmds = new Set([...src.matchAll(/case '([a-z-]+)'/g)].map((m) => m[1]));
  const bad = [];
  for (const f of docs) {
    if (PLANS.has(f)) continue;
    for (const m of read(f).replace(/route dns mesimot/g, 'route dns').matchAll(/(?:^|[\s`(])(?:node bin\/)?mesimot ([a-z][a-z-]+)/gm)) {
      if (!cmds.has(m[1])) bad.push(`${f}: mesimot ${m[1]}`);
    }
  }
  assert.deepStrictEqual([...new Set(bad)], []);
});

test('every scripts/ and deploy/ path mentioned exists', () => {
  const bad = [];
  for (const f of docs) {
    if (PLANS.has(f)) continue;
    for (const m of read(f).matchAll(/(?:^|[\s`(])((?:scripts|deploy)\/[A-Za-z0-9_./-]*[A-Za-z0-9_])/gm)) {
      if (!fs.existsSync(path.join(root, m[1]))) bad.push(`${f}: ${m[1]}`);
    }
  }
  assert.deepStrictEqual([...new Set(bad)], []);
});

test('the root files that CLAUDE.md and GEMINI.md point to exist', () => {
  for (const l of ['CLAUDE.md', 'GEMINI.md']) assert.strictEqual(fs.readlinkSync(path.join(root, l)), 'AGENTS.md');
});
