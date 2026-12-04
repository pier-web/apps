// Лицензия (ТЗ 9.1): единица — одновременно активное рабочее место; заказы,
// операции и сканы не ограничиваются.
//
// Лицензия — подписанный издателем документ (Ed25519 над каноническим JSON):
//   { orgId, seats, validUntil, graceDays, offlineDays, issuedAt, checkUrl? }
// Подпись проверяется открытым ключом издателя, вшитым в приложение: правка
// файла (больше мест, дальше срок) ломает подпись.
//
// Состояния:
//   valid    — срок не истёк;
//   grace    — срок истёк, но идёт льготный период: работа полная, предупреждение;
//   expired  — истекла и льготный период прошёл: новые смены не открываются,
//              начатая сборка не прерывается, доступ к данным остаётся;
//   unchecked — давно не было онлайн-проверки (offlineDays) — как expired для
//              новых смен (ТЗ 2.4: «подписанный файл с периодической онлайн-проверкой»);
//   none / invalid — лицензии нет или подпись не сошлась.

import { canonical } from './journal.js';
import { fromBase64, toBase64 } from './events.js';

/** Открытый ключ издателя Packplace. Закрытый — у издателя, не в репозитории. */
export const PUBLISHER_KEY = 'hVQ4fOzSXOi5mpKBy+i0UF0NzDFxZinf8dJF6xsufb4=';
const DAY = 86400000;

export async function verifyLicense(file, publisherKey = PUBLISHER_KEY) {
  try {
    const { license, signature } = typeof file === 'string' ? JSON.parse(file) : file;
    const key = await crypto.subtle.importKey('raw', fromBase64(publisherKey), { name: 'Ed25519' }, false, ['verify']);
    const ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, fromBase64(signature), new TextEncoder().encode(canonical(license)));
    return ok ? license : null;
  } catch {
    return null;
  }
}

export async function signLicense(license, privateKey) {
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, new TextEncoder().encode(canonical(license)));
  return { license, signature: toBase64(new Uint8Array(sig)) };
}

export const TRIAL_DAYS = 30;

/**
 * Состояние лицензии для организации.
 * @param {object|null} license  проверенная лицензия (verifyLicense) или null
 * @param {object} o  { orgId, now, lastCheck, activeSeats, createdAt }
 */
export function licenseState(license, { orgId, now = Date.now(), lastCheck = null, activeSeats = 1, createdAt = null } = {}) {
  // Пробный период — от создания организации, пока файл лицензии не установлен (пилот, ТЗ 9.1).
  if (!license && createdAt && now - createdAt < TRIAL_DAYS * DAY) return { state: 'trial', seats: 1, validUntil: createdAt + TRIAL_DAYS * DAY, graceUntil: createdAt + TRIAL_DAYS * DAY };
  if (!license) return { state: 'none', reason: 'license.none' };
  if (license.orgId !== orgId) return { state: 'invalid', reason: 'license.otherOrg' };
  const graceUntil = license.validUntil + (license.graceDays ?? 14) * DAY;
  const base = { seats: license.seats, validUntil: license.validUntil, graceUntil, daysLeft: Math.ceil((license.validUntil - now) / DAY) };
  if (activeSeats > license.seats) return { ...base, state: 'seats', reason: 'license.seatsExceeded' };
  if (license.checkUrl && lastCheck != null && now - lastCheck > (license.offlineDays ?? 14) * DAY) return { ...base, state: 'unchecked', reason: 'license.unchecked' };
  if (now <= license.validUntil) return { ...base, state: 'valid' };
  if (now <= graceUntil) return { ...base, state: 'grace' };
  return { ...base, state: 'expired', reason: 'license.expired' };
}

/** Можно ли открыть новую смену: в valid, grace и trial — да. */
export const canOpenShift = (st) => st.state === 'valid' || st.state === 'grace' || st.state === 'trial';
