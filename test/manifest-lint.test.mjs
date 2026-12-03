// Линтер редактора манифестов: поля выпусков (version, epwa.release, min_version,
// release_notes, update, publisher_key) — те же коды, что у `web-runtime check`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lint, isSemVer, compareSemVer, isPublisherKey } from '../src/manifest/lint.js';

const KEY = 'X2V/govHpwns7xUqBM9vu91Q4yKL5Fn+CwUR5BDMAZc=';
const codes = (doc) => new Set(lint(doc, { address: 'https://app.example/manifest.webmanifest' }).map((f) => f.code));

test('SemVer строго, как в Pier', () => {
  for (const ok of ['1.0.0', '0.10.0', '1.0.0-beta.1', '2.0.0+build.5']) assert.ok(isSemVer(ok), ok);
  for (const bad of ['1.0', 'v1.0.0', '01.0.0', '1.0.0-', '1.0.0-01', '']) assert.ok(!isSemVer(bad), bad);
  assert.equal(compareSemVer('1.0.0-beta', '1.0.0'), -1);
  assert.equal(compareSemVer('1.10.0', '1.9.9'), 1);
  assert.equal(compareSemVer('1.0.0-alpha.2', '1.0.0-alpha.10'), -1);
  assert.equal(compareSemVer('2.0.0+b', '2.0.0'), 0);
});

test('ключ издателя — 32 байта base64', () => {
  assert.ok(isPublisherKey(KEY));
  assert.ok(!isPublisherKey('abc'));
  assert.ok(!isPublisherKey(btoa('x'.repeat(31))));
});

test('неверные поля выпусков', () => {
  const found = codes({ start_url: '/', version: '1.0', epwa: { min_version: 'x', update: 'always', publisher_key: 'abc', release_notes: 5, release: 'https://cdn.example/r' } });
  for (const code of ['badVersion', 'badMinVersion', 'badUpdateMode', 'badPublisherKey', 'badReleaseNotes', 'foreignRelease']) assert.ok(found.has(code), code);
});

test('подписанный выпуск без замечаний', () => {
  const found = codes({ start_url: '/', version: '1.2.0', epwa: { release: '/pier-release', update: 'auto', publisher_key: KEY, min_version: '1.0.0', release_notes: '/changes' } });
  for (const code of ['badVersion', 'badMinVersion', 'badUpdateMode', 'badPublisherKey', 'foreignRelease', 'autoUpdateUnsigned', 'publisherKeyWithoutRelease', 'versionWithoutRelease', 'minVersionAboveVersion']) {
    assert.ok(!found.has(code), code);
  }
});

test('auto без ключа, версия без списка, ключ без списка', () => {
  const found = codes({ start_url: '/', version: '1.2.0', epwa: { update: 'auto', min_version: '2.0.0' } });
  for (const code of ['autoUpdateUnsigned', 'versionWithoutRelease', 'minVersionAboveVersion']) assert.ok(found.has(code), code);
  assert.ok(codes({ start_url: '/', epwa: { publisher_key: KEY } }).has('publisherKeyWithoutRelease'));
});
