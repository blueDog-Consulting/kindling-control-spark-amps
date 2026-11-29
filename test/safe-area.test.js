import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/app/styles.css', import.meta.url), 'utf8');
const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');

// The Android (edge-to-edge) and iOS apps draw the web view under the status bar. The full-screen Help panel
// on phones put its Close button there, so the guide could not be closed (issue #64).
test('the app opts into safe-area insets', () => {
  assert.match(html, /<meta name="viewport"[^>]*viewport-fit=cover/);
});

test('the Help panel keeps its Close button below the status bar', () => {
  const phone = css.slice(css.indexOf('dialog.help-dialog {'));
  assert.match(phone, /--sa-top:\s*env\(safe-area-inset-top/, 'help dialog reads the top inset');
  const media = phone.slice(phone.indexOf('@media (width < 560px)'));
  assert.match(media, /\.help-bar\s*\{[^}]*padding:\s*max\([^)]*var\(--sa-top\)/, 'phone help bar pads by the top inset');
  assert.match(media, /dialog\.help-dialog\s*\{[^}]*padding-bottom:\s*var\(--sa-bottom\)/, 'phone panel clears the gesture bar');
});
