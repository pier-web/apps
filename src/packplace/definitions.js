// Определения процессов: подпись и версии (ТЗ 3, 8.3).
//
// Определения с сервера подписаны его ключом (Ed25519 над каноническим JSON —
// тем же canonical(), что у журнала). Клиент не исполняет определение с
// неверной подписью: подменённый процесс мог бы, например, убрать проверку КИЗ.
// Ключ сервера закрепляется при регистрации места (доверие при первом
// использовании) — ключ, пришедший потом вместе с определениями, не в счёт.
//
// Встроенные определения (workflows.js) — часть кода приложения: их защищает
// подпись выпуска Pier (epwa.release), отдельной подписи им не нужно.
//
// Экземпляр привязан к неизменяемой версии: обновление определения не меняет
// запущенные экземпляры, поэтому все версии, на которых что-то начато,
// хранятся до конца смены.

import { canonical } from './journal.js';
import { toBase64, fromBase64 } from './events.js';

const enc = new TextEncoder();

export async function generateSigningKey() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, publicKey: toBase64(raw) };
}

export async function signDefinition(def, privateKey) {
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, enc.encode(canonical(def)));
  return toBase64(new Uint8Array(sig));
}

/** true — подпись верна; любая ошибка разбора — false, а не исключение. */
export async function verifyDefinition(def, signature, publicKey) {
  try {
    const key = await crypto.subtle.importKey('raw', fromBase64(publicKey), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, fromBase64(signature), enc.encode(canonical(def)));
  } catch {
    return false;
  }
}

/**
 * Каталог определений места: встроенные + принятые с сервера (с проверенной
 * подписью). get(id, version) — ровно та версия, на которой начат экземпляр.
 */
export async function openDefinitions(store, builtIn) {
  const accepted = (await store.get('workflow-defs')) || {};
  const key = (d) => `${d.id}@${d.version}`;
  const all = () => [...Object.values(builtIn), ...Object.values(accepted)];
  return {
    get(id, version) {
      return all().find((d) => d.id === id && (version == null || d.version === version)) || null;
    },
    /** Самая новая версия процесса. */
    latest(id) {
      return all().filter((d) => d.id === id).sort((a, b) => b.version - a.version)[0] || null;
    },
    ids() { return [...new Set(all().map((d) => d.id))]; },
    /**
     * Принять определения с сервера: только с верной подписью закреплённым
     * ключом; отклонённые возвращаются списком (их видит администратор).
     */
    async accept(list, publicKey, validate) {
      const rejected = [];
      for (const { definition, signature } of list || []) {
        if (!publicKey || !(await verifyDefinition(definition, signature, publicKey))) { rejected.push({ id: definition?.id, version: definition?.version, reason: 'workflow.badSignature' }); continue; }
        const check = validate(definition);
        if (!check.ok) { rejected.push({ id: definition.id, version: definition.version, reason: 'workflow.invalid', errors: check.errors }); continue; }
        if (builtIn[definition.id]?.version === definition.version) continue;
        accepted[key(definition)] = definition;
      }
      await store.put('workflow-defs', accepted);
      return { rejected };
    },
  };
}
