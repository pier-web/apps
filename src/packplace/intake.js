// Приём считывания: что именно отсканировали, ещё до процесса.
//
//   служебный токен  → operator.command (или вход по карте)
//   КИЗ              → barcode.scanned { kind: 'kiz', kizId }; сами байты —
//                      в marking_codes, в журнал попадает только cis без
//                      криптохвоста и ссылка kizId (ТЗ 5.5)
//   стикер заказа    → barcode.scanned { kind: 'label' }
//   остальное        → barcode.scanned { kind: 'product' }
//
// КИЗ с клавиатуры не принимается вовсе (ТЗ 4.1): kizError, а не «починка».

import { readServiceCode } from './tokens.js';
import { parseMarkingCode, looksLikeMarking, asText, asBytes } from './gs1.js';
import { sha256Hex } from './journal.js';
import { toBase64 } from './events.js';

/** Хранилище кодов маркировки: kizId → { raw (base64 байт), cis, gtin }. */
export async function openMarking(store) {
  const map = new Map();
  for (const r of await store.read('marking_codes')) map.set(r.id, r);
  return {
    async put(record) {
      if (map.has(record.id)) return;
      await store.append('marking_codes', record);
      map.set(record.id, record);
    },
    async get(id) { return map.get(id) || null; },
    has: (id) => map.has(id),
    size: () => map.size,
  };
}

/**
 * @param {object} scan     { code, bytes, transport, symbology } — из адаптера сканера
 * @param {object} ctx      { org, orgKey, marking, isStickerCode(code) }
 * @returns {Promise<{ type, payload, rejected? }>}
 */
export async function intake(scan, ctx) {
  const text = scan.bytes ? asText(scan.bytes) : scan.code;
  const service = await readServiceCode(scan.code, ctx.org, ctx.orgKey);
  if (service?.kind === 'command') return { type: 'operator.command', payload: { command: service.command, transport: scan.transport } };
  if (service?.kind === 'card') return { type: 'operator.card', payload: { userId: service.userId, version: service.version } };
  if (service?.kind === 'rejected') return { type: 'scan.rejected', payload: { reason: service.reason, params: service.params || null } };

  if (looksLikeMarking(text) || scan.symbology === 'gs1-datamatrix' || scan.symbology === 'datamatrix') {
    if (scan.transport === 'keyboard') return { type: 'barcode.scanned', payload: { kind: 'kiz', code: '', kizError: 'kiz.keyboardForbidden', transport: scan.transport } };
    const parsed = parseMarkingCode(text);
    if (!parsed.ok) return { type: 'barcode.scanned', payload: { kind: 'kiz', code: '', kizError: parsed.error, transport: scan.transport } };
    // Идентификатор — хеш байтов кода: один и тот же КИЗ всегда один id.
    const id = `K${(await sha256Hex(text)).slice(0, 24)}`;
    await ctx.marking.put({ id, raw: toBase64(asBytes(text)), cis: parsed.cis, gtin: parsed.gtin });
    return { type: 'barcode.scanned', payload: { kind: 'kiz', code: parsed.cis, kizId: id, gtin: parsed.gtin, transport: scan.transport } };
  }

  const code = scan.code.trim();
  const kind = ctx.isStickerCode?.(code) ? 'label' : 'product';
  return { type: 'barcode.scanned', payload: { kind, code, symbology: scan.symbology || null, transport: scan.transport } };
}

/** Журнальная форма события: без сырых байтов (КИЗ, служебные токены). */
export function redactEvent(event) {
  const { raw: _raw, ...rest } = event;
  if (rest.payload?.bytes) {
    const { bytes: _bytes, ...payload } = rest.payload;
    return { ...rest, payload };
  }
  return rest;
}
