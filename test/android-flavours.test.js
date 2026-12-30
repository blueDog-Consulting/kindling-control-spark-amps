// The in-app updater must exist only in the GitHub APK ("direct" flavour), never in the Google Play bundle:
// Play forbids self-updating apps and REQUEST_INSTALL_PACKAGES for that purpose (docs/APPS.md#in-app-updates).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const javaFiles = (dir) => readdirSync(new URL(dir, root), { recursive: true }).filter((f) => String(f).endsWith('.java'));

test('REQUEST_INSTALL_PACKAGES is only in the direct flavour', () => {
  assert.doesNotMatch(read('android/app/src/main/AndroidManifest.xml'), /REQUEST_INSTALL_PACKAGES/);
  assert.match(read('android/app/src/direct/AndroidManifest.xml'), /android\.permission\.REQUEST_INSTALL_PACKAGES/);
  assert.ok(!existsSync(new URL('android/app/src/play/AndroidManifest.xml', root)) || !/INSTALL_PACKAGES/.test(read('android/app/src/play/AndroidManifest.xml')));
});

test('the updater plugin is only in the direct flavour, and both flavours register their plugins', () => {
  assert.deepEqual(javaFiles('android/app/src/direct/').map(String).sort(), [
    'java/dev/bluedog/kindlingcontrol/AppUpdaterPlugin.java',
    'java/dev/bluedog/kindlingcontrol/Distribution.java',
  ]);
  assert.deepEqual(javaFiles('android/app/src/play/').map(String), ['java/dev/bluedog/kindlingcontrol/Distribution.java']);
  assert.doesNotMatch(read('android/app/src/play/java/dev/bluedog/kindlingcontrol/Distribution.java'), /AppUpdater|registerPlugin\(/);
  for (const f of javaFiles('android/app/src/main/')) {
    assert.doesNotMatch(read(`android/app/src/main/${f}`), /AppUpdater|INSTALL_PACKAGES|PackageInstaller/, f);
  }
  assert.match(read('android/app/src/main/java/dev/bluedog/kindlingcontrol/MainActivity.java'), /Distribution\.registerPlugins\(this\);\s*super\.onCreate/);
});

test('gradle defines the flavours and the build script builds the APK from direct and the bundle from play', () => {
  const gradle = read('android/app/build.gradle');
  assert.match(gradle, /productFlavors\s*\{[\s\S]*direct\s*\{[\s\S]*play\s*\{/);
  const sh = read('tools/release-android.sh');
  assert.match(sh, /assembleDirectRelease bundlePlayRelease/);
  assert.match(sh, /assembleDirectDebug/);
  assert.match(sh, /apk\/direct\/release\/app-direct-release\.apk/);
  assert.match(sh, /bundle\/playRelease\/app-play-release\.aab/);
  assert.doesNotMatch(sh, /assembleRelease|bundleRelease|bundleDirect|assemblePlayRelease/);
});

test('the plugin only downloads this repository\'s release APKs', () => {
  const java = read('android/app/src/direct/java/dev/bluedog/kindlingcontrol/AppUpdaterPlugin.java');
  assert.match(java, /"https:\/\/github\.com\/bluedog-consulting\/kindling-control-spark-amps\/releases\/download\/"/);
  assert.match(java, /MessageDigest\.getInstance\("SHA-256"\)/);
  assert.match(java, /com\.android\.vending/, 'unavailable when Google Play installed the app');
});
