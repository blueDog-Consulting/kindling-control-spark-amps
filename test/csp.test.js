import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ENDPOINT, LOG_ENDPOINT } from '../src/app/telemetry.js';
import { RELEASES_API } from '../src/app/updates.js';

const page = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
const csp = (html) => {
  const m = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(m, 'page has a CSP meta tag');
  return Object.fromEntries(m[1].split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
};

test('the app page has a strict CSP that still allows the error-report endpoint', () => {
  const html = page('index.html');
  const p = csp(html);
  assert.deepEqual(p['script-src'], ["'self'"]);
  assert.deepEqual(p['style-src'], ["'self'"]);
  assert.deepEqual(p['object-src'], ["'none'"]);
  for (const url of [ENDPOINT, LOG_ENDPOINT, RELEASES_API].filter(Boolean)) {
    assert.ok(p['connect-src'].includes(new URL(url).origin), `connect-src allows ${url}`);
  }
  // The CSP only covers what follows it, so it must come before any script or stylesheet.
  assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<script'));
  assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<link rel="stylesheet"'));
});

test('no inline script, inline style or style attributes in the app pages', () => {
  for (const p of ['index.html', 'console.html']) {
    const html = page(p);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, `${p}: inline <script>`);
    assert.doesNotMatch(html, /<style[\s>]/, `${p}: <style>`);
    assert.doesNotMatch(html, /\sstyle="/, `${p}: style attribute`);
    assert.doesNotMatch(html, /\son[a-z]+="/, `${p}: inline event handler`);
  }
});

test('the popped-out Console page runs no script of its own', () => {
  assert.deepEqual(csp(page('console.html'))['script-src'], ["'none'"]);
});
