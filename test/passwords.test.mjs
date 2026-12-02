// Тесты «Паролей» (src/passwords): node --test test/passwords.test.mjs
// Криптография — та же WebCrypto, что в браузере (globalThis.crypto.subtle в Node).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createVault, openPasswordSlot, decryptContent, encryptContent, makePasswordSlot, makeDeviceSlot, openDeviceSlot,
  parseVaultFile, backupOf, toB64, fromB64, VaultError, PBKDF2_ITERATIONS,
} from '../src/passwords/vault.js';
import { hotp, totp, parseTotp, base32Decode, base32Encode, groupCode } from '../src/passwords/totp.js';
import {
  charsEntropy, charsetsFor, generateChars, generatePassphrase, generatePronounceable, estimateStrength, randomInt, SETS,
} from '../src/passwords/generator.js';
import { WORDS } from '../src/passwords/wordlist.js';
import { parseCSV, importCSV, exportCSV, detectFormat } from '../src/passwords/csv.js';

const ascii = (s) => new TextEncoder().encode(s);

// ---------- TOTP: RFC 6238, приложение B ----------
const SEEDS = {
  SHA1: ascii('12345678901234567890'),
  SHA256: ascii('12345678901234567890123456789012'),
  SHA512: ascii('1234567890123456789012345678901234567890123456789012345678901234'),
};
const VECTORS = [
  [59, '94287082', '46119246', '90693936'],
  [1111111109, '07081804', '68084774', '25091201'],
  [1111111111, '14050471', '67062674', '99943326'],
  [1234567890, '89005924', '91819424', '93441116'],
  [2000000000, '69279037', '90698825', '38618901'],
  [20000000000, '65353130', '77737706', '47863826'],
];

test('TOTP: RFC 6238 test vectors (SHA-1, SHA-256, SHA-512, 8 digits, 30 s)', async () => {
  for (const [time, sha1, sha256, sha512] of VECTORS) {
    for (const [algorithm, expected] of [['SHA1', sha1], ['SHA256', sha256], ['SHA512', sha512]]) {
      const { code } = await totp({ secret: SEEDS[algorithm], algorithm, digits: 8, period: 30 }, time * 1000);
      assert.equal(code, expected, `${algorithm} @ ${time}`);
    }
  }
});

test('HOTP: RFC 4226 appendix D, 6 digits', async () => {
  const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  for (let i = 0; i < expected.length; i++) assert.equal(await hotp(SEEDS.SHA1, i), expected[i]);
});

test('TOTP: remaining seconds and 6-digit default', async () => {
  const r = await totp({ secret: SEEDS.SHA1, algorithm: 'SHA1', digits: 6, period: 30 }, 59_000);
  assert.equal(r.code, '287082');
  assert.equal(r.remaining, 1);
  assert.equal(groupCode('287082'), '287 082');
  assert.equal(groupCode('94287082'), '9428 7082');
});

test('base32 round trip and otpauth:// parsing', () => {
  const b32 = base32Encode(SEEDS.SHA1);
  assert.equal(b32, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.deepEqual(base32Decode(b32.toLowerCase().replace(/(.{4})/g, '$1 ')), SEEDS.SHA1);
  assert.equal(base32Decode('not base32!'), null);

  const p = parseTotp('otpauth://totp/Example:alice@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Example&algorithm=SHA256&digits=8&period=60');
  assert.equal(p.issuer, 'Example');
  assert.equal(p.account, 'alice@example.com');
  assert.equal(p.algorithm, 'SHA256');
  assert.equal(p.digits, 8);
  assert.equal(p.period, 60);
  assert.equal(parseTotp('JBSW Y3DP EHPK 3PXP').digits, 6);
  assert.equal(parseTotp('otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1'), null);
  assert.equal(parseTotp('otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=MD5'), null);
  assert.equal(parseTotp(''), null);
});

// ---------- Генератор ----------
test('randomInt is in range and covers it', () => {
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const n = randomInt(7);
    assert.ok(n >= 0 && n < 7);
    seen.add(n);
  }
  assert.equal(seen.size, 7);
});

test('character passwords: exact entropy bounds and every chosen set present', () => {
  const all = charsetsFor({});
  const pool = all.join('').length;
  assert.equal(pool, 26 + 26 + 10 + SETS.symbols.length);
  for (const length of [8, 16, 20, 32, 64]) {
    const bits = charsEntropy(length, all);
    // Требование «каждый набор есть» отнимает чуть-чуть: меньше полного перебора, но
    // не больше нескольких бит даже на коротких.
    assert.ok(bits < length * Math.log2(pool), `${length}: ${bits}`);
    assert.ok(bits > length * Math.log2(pool) - 3, `${length}: ${bits}`);
  }
  // Один набор — ровно L·log2(N).
  assert.ok(Math.abs(charsEntropy(10, [SETS.digits]) - 10 * Math.log2(10)) < 1e-9);
  // Длинный пароль не теряет точность (BigInt).
  assert.ok(Math.abs(charsEntropy(128, all) - 128 * Math.log2(pool)) < 0.01);

  for (let i = 0; i < 200; i++) {
    const { password, bits } = generateChars({ length: 12, avoidAmbiguous: true });
    assert.equal(password.length, 12);
    assert.match(password, /[a-z]/);
    assert.match(password, /[A-Z]/);
    assert.match(password, /[0-9]/);
    assert.match(password, /[^a-zA-Z0-9]/);
    assert.doesNotMatch(password, /[lI1O0o|]/);
    assert.ok(bits > 70 && bits < 12 * Math.log2(pool));
  }
  const digitsOnly = generateChars({ length: 6, lower: false, upper: false, symbols: false });
  assert.match(digitsOnly.password, /^\d{6}$/);
  assert.ok(Math.abs(digitsOnly.bits - 6 * Math.log2(10)) < 1e-9);
  assert.throws(() => generateChars({ lower: false, upper: false, digits: false, symbols: false }));
});

test('passphrases and pronounceable passwords: entropy from the choices made', () => {
  assert.equal(WORDS.length, 2048);
  assert.equal(new Set(WORDS).size, 2048);
  const p = generatePassphrase({ words: 5, separator: '-' });
  assert.equal(p.password.split('-').length, 5);
  assert.ok(p.password.split('-').every((w) => WORDS.includes(w)));
  assert.equal(p.bits, 55);
  const q = generatePassphrase({ words: 6, separator: ' ', capitalize: true, number: true });
  assert.ok(Math.abs(q.bits - (66 + Math.log2(6) + Math.log2(10) + Math.log2(6))) < 1e-9);
  assert.match(q.password, /[A-Z]/);
  assert.match(q.password, /\d/);

  const r = generatePronounceable({ syllables: 5, capitalize: false, number: false });
  assert.match(r.password, /^([bdfghjklmnprstvwz][aeiou][lmnrst]?){5}$/);
  assert.ok(Math.abs(r.bits - 5 * Math.log2(595)) < 1e-9);
});

test('strength estimate is honest about human passwords', () => {
  assert.equal(estimateStrength('password').label, 'weak');
  assert.equal(estimateStrength('P@ssw0rd').label, 'weak');
  assert.equal(estimateStrength('qwerty123').label, 'weak');
  assert.equal(estimateStrength('aaaaaaaaaaaa').label, 'weak');
  assert.ok(estimateStrength('Summer2024!').bits < 45);
  assert.ok(estimateStrength('correct-horse-battery-staple').bits < 80);
  assert.ok(estimateStrength('correct-horse-battery-staple').bits < 28 * Math.log2(59));
  assert.ok(estimateStrength(generateChars({ length: 20 }).password).bits > 100);
  // Замены букв цифрами перебор знает: xkcd 936 оценивает Tr0ub4dor&3 в ~28 бит.
  assert.ok(estimateStrength('Tr0ub4dor&3').bits < 45);
  assert.equal(estimateStrength('').label, 'empty');
});

// ---------- CSV ----------
test('CSV parser: quotes, escaped quotes, newlines inside fields, BOM, CRLF', () => {
  const rows = parseCSV('﻿a,b,c\r\n"x, y","he said ""hi""","line1\nline2"\r\n\r\n1,,3');
  assert.deepEqual(rows, [['a', 'b', 'c'], ['x, y', 'he said "hi"', 'line1\nline2'], ['1', '', '3']]);
  assert.deepEqual(parseCSV('a;b\n1;2'), [['a', 'b'], ['1', '2']]);
});

test('CSV import: Chrome', () => {
  const { format, entries } = importCSV('name,url,username,password,note\ngithub.com,https://github.com/login,octo,s3cr3t,"two\nlines"\n');
  assert.equal(format, 'chrome');
  assert.deepEqual(entries[0], {
    title: 'github.com', username: 'octo', password: 's3cr3t', urls: ['https://github.com/login'], notes: 'two\nlines',
    totp: '', folder: '', tags: [], favorite: false, fields: [],
  });
});

test('CSV import: Firefox (title from the host, browser service rows skipped)', () => {
  const csv = '"url","username","password","httpRealm","formActionOrigin","guid","timeCreated","timeLastUsed","timePasswordChanged"\n'
    + '"https://www.example.org","me@example.org","pw1","","https://www.example.org","{1}","1","2","3"\n'
    + '"chrome://FirefoxAccounts","x","y","Firefox Accounts credentials","","{2}","1","2","3"\n';
  const { format, entries, skipped } = importCSV(csv);
  assert.equal(format, 'firefox');
  assert.equal(entries.length, 1);
  assert.equal(skipped, 1);
  assert.equal(entries[0].title, 'example.org');
  assert.equal(entries[0].username, 'me@example.org');
});

test('CSV import: Bitwarden (folder, favorite, custom fields, TOTP, cards skipped)', () => {
  const csv = 'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n'
    + 'Work,1,login,Mail,,"PIN: 1234\nRecovery: abc",0,"https://mail.example.com,https://example.com",ann,pw,otpauth://totp/Mail?secret=JBSWY3DPEHPK3PXP\n'
    + ',,card,Visa,,,0,,,,\n'
    + ',,note,Wi-Fi,"guest / letmein",,0,,,,\n';
  const { format, entries, skipped } = importCSV(csv);
  assert.equal(format, 'bitwarden');
  assert.equal(skipped, 1);
  assert.equal(entries.length, 2);
  const [mail, note] = entries;
  assert.equal(mail.folder, 'Work');
  assert.equal(mail.favorite, true);
  assert.deepEqual(mail.urls, ['https://mail.example.com', 'https://example.com']);
  assert.deepEqual(mail.fields, [{ name: 'PIN', value: '1234', hidden: false }, { name: 'Recovery', value: 'abc', hidden: false }]);
  assert.ok(parseTotp(mail.totp));
  assert.equal(note.title, 'Wi-Fi');
  assert.equal(note.notes, 'guest / letmein');
});

test('CSV import: 1Password, Safari, KeePassXC', () => {
  const op = importCSV('"Title","Url","Username","Password","OTPAuth","Favorite","Archived","Tags","Notes"\n'
    + '"Bank","https://bank.example","u1","p1","","true","false","money,home","n"\n'
    + '"Old","","u2","p2","","false","true","",""\n');
  assert.equal(op.format, '1password');
  assert.equal(op.entries.length, 1);
  assert.deepEqual(op.entries[0].tags, ['money', 'home']);
  assert.equal(op.entries[0].favorite, true);

  const safari = importCSV('Title,URL,Username,Password,Notes,OTPAuth\nShop,https://shop.example/,me,pw,,otpauth://totp/Shop?secret=JBSWY3DPEHPK3PXP\n');
  assert.equal(safari.format, 'safari');
  assert.equal(safari.entries[0].totp.startsWith('otpauth://'), true);

  const kp = importCSV('"Group","Title","Username","Password","URL","Notes","TOTP","Icon","Last Modified","Created"\n'
    + '"Root/Email","Post","p","q","https://post.example","","","0","",""\n');
  assert.equal(kp.format, 'keepassxc');
  assert.equal(kp.entries[0].folder, 'Email');
});

test('CSV export round-trips through import', () => {
  const entries = [{
    title: 'A "quoted", title', username: 'me', password: 'p,w"\n', urls: ['https://a.example', 'https://b.example'],
    notes: 'multi\nline', totp: 'JBSWY3DPEHPK3PXP', folder: 'F', tags: ['x', 'y'], favorite: true, fields: [],
  }];
  const back = importCSV(exportCSV(entries));
  assert.equal(back.format, 'passwords');
  assert.deepEqual(back.entries, entries);
  assert.equal(detectFormat(['name', 'url', 'username', 'password', 'note']), 'chrome');
});

// ---------- Хранилище ----------
// Слот пароля с меньшим числом итераций — только ради скорости тестов; один тест
// ниже проверяет значение по умолчанию.
const FAST = { iterations: 100_000 };

test('vault: encrypt/decrypt round trip with the master password', async () => {
  const content = { version: 1, entries: [{ id: '1', title: 'Пример', password: 'p@ss — ✓' }] };
  const { vk, file } = await createVault('correct horse battery staple', content, FAST);
  const text = JSON.stringify(file);
  assert.ok(!text.includes('Пример') && !text.includes('p@ss'), 'no plaintext in the file');
  const parsed = parseVaultFile(text);
  const slot = parsed.slots.find((s) => s.type === 'password');
  assert.equal(fromB64(slot.salt).length, 16);
  const opened = await openPasswordSlot(slot, 'correct horse battery staple');
  assert.deepEqual(opened, vk);
  assert.deepEqual(await decryptContent(opened, parsed.vault), content);
  // Каждое сохранение — новый IV.
  const again = await encryptContent(vk, content);
  assert.notEqual(again.iv, parsed.vault.iv);
});

test('vault: wrong password and tampering fail', async () => {
  const { file } = await createVault('right', { entries: [] }, FAST);
  const slot = file.slots[0];
  await assert.rejects(openPasswordSlot(slot, 'wrong'), (e) => e instanceof VaultError && e.code === 'wrong-password');
  // Пароль в другой нормализации Unicode — тот же пароль.
  const { file: f2 } = await createVault('й', { entries: [] }, FAST);
  assert.ok(await openPasswordSlot(f2.slots[0], 'й'));

  const vk = await openPasswordSlot(slot, 'right');
  const bytes = fromB64(file.vault.data);
  bytes[0] ^= 1;
  await assert.rejects(decryptContent(vk, { ...file.vault, data: toB64(bytes) }), (e) => e.code === 'corrupt');
  // Завёрнутый VK нельзя подсунуть вместо содержимого (разный AAD).
  await assert.rejects(decryptContent(vk, { iv: slot.iv, data: slot.data }), (e) => e.code === 'corrupt');
  // Ослабленный подменой слот не принимается.
  await assert.rejects(openPasswordSlot({ ...slot, iterations: 1 }, 'right'), (e) => e.code === 'format');
  assert.throws(() => parseVaultFile('{"format":"x"}'), (e) => e.code === 'format');
});

test('vault: default PBKDF2 cost is at least 600 000 iterations', async () => {
  assert.ok(PBKDF2_ITERATIONS >= 600_000);
  const vk = new Uint8Array(32).fill(7);
  const slot = await makePasswordSlot(vk, 'x');
  assert.equal(slot.iterations, PBKDF2_ITERATIONS);
  assert.deepEqual(await openPasswordSlot(slot, 'x'), vk);
});

test('vault: device slot (ECIES to a P-256 key that only the device can use)', async () => {
  const subtle = globalThis.crypto.subtle;
  // Ключ «устройства» — обычная пара WebCrypto; в Pier это epwa.keys (Secure Enclave / TPM).
  const device = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const devicePub = toB64(await subtle.exportKey('spki', device.publicKey));
  const deriveBits = async (peerB64) => {
    const peer = await subtle.importKey('spki', fromB64(peerB64), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    return toB64(await subtle.deriveBits({ name: 'ECDH', public: peer }, device.privateKey, 256));
  };
  const vk = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const slot = await makeDeviceSlot(vk, devicePub, { key: 'vault-unlock', hardware: true });
  assert.equal(slot.type, 'device');
  assert.deepEqual(await openDeviceSlot(slot, await deriveBits(slot.epk)), vk);

  const other = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const peer = await subtle.importKey('spki', fromB64(slot.epk), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const wrong = toB64(await subtle.deriveBits({ name: 'ECDH', public: peer }, other.privateKey, 256));
  await assert.rejects(openDeviceSlot(slot, wrong), (e) => e.code === 'corrupt');
});

test('vault: backup keeps only the password slot', async () => {
  const { file } = await createVault('pw', { entries: [] }, FAST);
  file.slots.push({ type: 'device', key: 'k' }, { type: 'secret', key: 'vault-key', protection: 'securityKey' });
  const backup = backupOf(file);
  assert.deepEqual(backup.slots.map((s) => s.type), ['password']);
  assert.equal(backup.backup, true);
  assert.ok(parseVaultFile(JSON.stringify(backup)));
});
