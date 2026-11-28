import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { findUnpinned, pinText, shaFromLsRemote } from '../tools/pin-actions.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

test('finds tag-pinned actions and skips SHAs, local actions and docker images', () => {
  const yml = [
    '      - uses: actions/checkout@v7',
    `      - uses: actions/setup-node@${A} # v7`,
    '      - uses: ./.github/actions/local',
    '      - uses: docker://alpine:3',
    '      - uses: github/codeql-action/init@v4 # scanning',
  ].join('\n');
  assert.deepEqual(findUnpinned(yml).map((u) => `${u.line} ${u.repo}${u.path}@${u.ref}`), [
    '1 actions/checkout@v7',
    '5 github/codeql-action/init@v4',
  ]);
});

test('pins to the SHA and keeps the tag and any comment', () => {
  const yml = '      - uses: actions/checkout@v7\n      - uses: android-actions/setup-android@v4 # installs the SDK\n';
  const out = pinText(yml, (repo) => (repo === 'actions/checkout' ? A : B));
  assert.equal(out, `      - uses: actions/checkout@${A} # v7\n      - uses: android-actions/setup-android@${B} # v4 installs the SDK\n`);
  assert.deepEqual(findUnpinned(out), []);
  assert.equal(pinText(out, () => assert.fail('already pinned')), out);
});

test('refuses to write a line it could not resolve', () => {
  assert.throws(() => pinText('  - uses: actions/checkout@v99', () => null), /could not resolve actions\/checkout@v99/);
});

test('reads ls-remote output, preferring the peeled commit of an annotated tag', () => {
  const out = `${A}\trefs/tags/v7\n${B}\trefs/tags/v7^{}\n`;
  assert.equal(shaFromLsRemote(out, 'v7'), B);
  assert.equal(shaFromLsRemote(`${A}\trefs/tags/v7\n`, 'v7'), A);
  assert.equal(shaFromLsRemote(`${A}\trefs/heads/main\n`, 'main'), A);
  assert.equal(shaFromLsRemote('', 'v7'), null);
});

test('every workflow `uses:` line is understood by the pinning tool', () => {
  const dir = new URL('../.github/workflows/', import.meta.url);
  for (const f of readdirSync(dir)) {
    const text = readFileSync(new URL(f, dir), 'utf8');
    const uses = text.split('\n').filter((l) => /^\s*-?\s*uses:/.test(l) && !/uses:\s*(\.\/|docker:)/.test(l));
    const known = uses.filter((l) => /@[0-9a-f]{40}\b/.test(l)).length + findUnpinned(text).length;
    assert.equal(known, uses.length, `${f}: a uses: line the tool doesn't parse`);
  }
});
