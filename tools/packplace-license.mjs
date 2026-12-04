#!/usr/bin/env node
// Выпуск лицензии Packplace (ТЗ 9.1) — у издателя, не на рабочем месте.
//   node tools/packplace-license.mjs --org ACME01 --seats 3 --until 2027-12-31 [--grace 14] [--offline 14] [--check-url URL] > acme.license.json
// Ключ — ~/.config/packplace/license-key.json (или PACKPLACE_LICENSE_KEY=путь):
// { publicKey, privateKey: JWK }. Открытая часть вшита в src/packplace/license.js.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { signLicense, verifyLicense } from '../src/packplace/license.js';

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map((a) => { const [k, ...v] = a.trim().split(/\s+/); return [k, v.join(' ')]; }));
if (!args.org || !args.seats || !args.until) {
  console.error('usage: --org <id> --seats <n> --until <YYYY-MM-DD> [--grace 14] [--offline 14] [--check-url URL]');
  process.exit(2);
}
const keyFile = process.env.PACKPLACE_LICENSE_KEY || `${homedir()}/.config/packplace/license-key.json`;
const { publicKey, privateKey } = JSON.parse(readFileSync(keyFile, 'utf8'));
const key = await crypto.subtle.importKey('jwk', privateKey, { name: 'Ed25519' }, false, ['sign']);
const license = {
  orgId: args.org.toUpperCase(),
  seats: Number(args.seats),
  validUntil: Date.parse(`${args.until}T23:59:59Z`),
  graceDays: Number(args.grace ?? 14),
  offlineDays: Number(args.offline ?? 14),
  issuedAt: Date.now(),
  ...(args['check-url'] ? { checkUrl: args['check-url'] } : {}),
};
const file = await signLicense(license, key);
if (!(await verifyLicense(file, publicKey))) { console.error('self-check failed'); process.exit(1); }
process.stdout.write(`${JSON.stringify(file, null, 2)}\n`);
