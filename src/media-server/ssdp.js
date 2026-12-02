// SSDP (UPnP Device Architecture 1.0, глава 1): разбор M-SEARCH и NOTIFY, сборка
// ответов и объявлений. Без DOM — проверяется в test/media-server.test.mjs.

import { DEVICE_TYPE, CDS_TYPE, CMS_TYPE } from './xml.js';

export const SSDP_ADDRESS = '239.255.255.250';
export const SSDP_PORT = 1900;
export const MAX_AGE = 1800;

/** Дейтаграмма SSDP → { method, target, status, headers } (имена полей — в нижнем регистре) или null. */
export function parseSSDP(text) {
  const lines = String(text).split(/\r?\n/);
  const first = (lines.shift() || '').trim();
  let method = null;
  let status = null;
  let target = null;
  const request = /^([A-Z-]+) (\S+) HTTP\/1\.\d$/i.exec(first);
  const response = /^HTTP\/1\.\d (\d{3})/i.exec(first);
  if (request) { method = request[1].toUpperCase(); target = request[2]; }
  else if (response) status = Number(response[1]);
  else return null;
  const headers = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { method, target, status, headers };
}

/** Все типы поиска, на которые отвечает устройство, и USN каждого. */
export function advertisements(uuid) {
  const udn = `uuid:${uuid}`;
  return [
    { nt: 'upnp:rootdevice', usn: `${udn}::upnp:rootdevice` },
    { nt: udn, usn: udn },
    { nt: DEVICE_TYPE, usn: `${udn}::${DEVICE_TYPE}` },
    { nt: CDS_TYPE, usn: `${udn}::${CDS_TYPE}` },
    { nt: CMS_TYPE, usn: `${udn}::${CMS_TYPE}` },
  ];
}

/**
 * Что ответить на ST из M-SEARCH: ssdp:all — всё; конкретный тип — он же. Версия
 * типа (…:MediaServer:1) у запроса может быть ниже нашей — отвечаем своей ниже или
 * равной (UDA 1.2.2); выше — не отвечаем.
 */
export function matchSearch(st, uuid) {
  const all = advertisements(uuid);
  const target = String(st || '').trim();
  if (target === 'ssdp:all') return all;
  const exact = all.filter((a) => a.nt.toLowerCase() === target.toLowerCase());
  if (exact.length) return exact;
  const versioned = /^(urn:[^:]+:(?:device|service):[^:]+):(\d+)$/i.exec(target);
  if (versioned) {
    const hit = all.find((a) => a.nt.toLowerCase().startsWith(versioned[1].toLowerCase() + ':'));
    if (hit && Number(hit.nt.split(':').pop()) >= Number(versioned[2])) return [{ nt: target, usn: hit.usn.replace(hit.nt, target) }];
  }
  return [];
}

/** Это M-SEARCH, на который надо отвечать? (MAN: "ssdp:discover", ST есть) */
export function isSearch(message) {
  return !!message && message.method === 'M-SEARCH'
    && /^"?ssdp:discover"?$/i.test(message.headers.man || '') && !!message.headers.st;
}

/**
 * Задержка ответа на M-SEARCH: случайная в пределах MX (UDA 1.3.3), но не больше
 * 5 с — у некоторых клиентов MX 120, а ждать столько бессмысленно. random — для тестов.
 */
export function searchDelay(mx, random = Math.random) {
  const seconds = Math.min(Math.max(Number.parseInt(mx, 10) || 1, 1), 5);
  return Math.floor(random() * seconds * 1000);
}

/** Ответ на M-SEARCH (UDA 1.3.3). */
export function searchResponse({ st, usn, location, server, date = new Date().toUTCString(), bootId = 1, configId = 1 }) {
  return [
    'HTTP/1.1 200 OK',
    `CACHE-CONTROL: max-age=${MAX_AGE}`,
    `DATE: ${date}`,
    'EXT:',
    `LOCATION: ${location}`,
    `SERVER: ${server}`,
    `ST: ${st}`,
    `USN: ${usn}`,
    `BOOTID.UPNP.ORG: ${bootId}`,
    `CONFIGID.UPNP.ORG: ${configId}`,
    'Content-Length: 0',
    '', '',
  ].join('\r\n');
}

/** NOTIFY ssdp:alive или ssdp:byebye в группу (UDA 1.2.2, 1.2.3). */
export function notify({ nt, usn, location, server, alive = true, bootId = 1, configId = 1 }) {
  const lines = [
    'NOTIFY * HTTP/1.1',
    `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}`,
    `NT: ${nt}`,
    `NTS: ${alive ? 'ssdp:alive' : 'ssdp:byebye'}`,
    `USN: ${usn}`,
  ];
  if (alive) lines.push(`CACHE-CONTROL: max-age=${MAX_AGE}`, `LOCATION: ${location}`, `SERVER: ${server}`);
  lines.push(`BOOTID.UPNP.ORG: ${bootId}`, `CONFIGID.UPNP.ORG: ${configId}`, '', '');
  return lines.join('\r\n');
}

/**
 * Свой адрес в сети узнать странице не у кого, поэтому сервер сам себе пишет:
 * M-SEARCH с этим ST уходит в группу, а петля рассылки возвращает его нам — с
 * адресом интерфейса, через который он ушёл, в remote.host.
 */
export const probeTarget = (nonce) => `urn:apps-bythe-net:probe:${nonce}`;

export function probeMessage(nonce) {
  return [
    'M-SEARCH * HTTP/1.1',
    `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}`,
    'MAN: "ssdp:discover"',
    'MX: 1',
    `ST: ${probeTarget(nonce)}`,
    '', '',
  ].join('\r\n');
}

/** IPv4 из remote.host: «::ffff:192.168.1.5» → «192.168.1.5»; IPv6 и мусор — null. */
export function ipv4(host) {
  const m = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(String(host || ''));
  return m && m[1].split('.').every((n) => Number(n) <= 255) ? m[1] : null;
}

const toInt = (ip) => ip.split('.').reduce((acc, n) => (acc * 256) + Number(n), 0);

/**
 * Какой из своих адресов назвать клиенту в LOCATION: из той же сети, что и он
 * (больше общих старших битов), петлю — только петле. Маски подсети странице не
 * видно, так что «та же сеть» — по общему префиксу.
 */
export function pickAddress(addresses, client) {
  const list = (addresses || []).filter(Boolean);
  if (!list.length) return null;
  const peer = ipv4(client);
  const external = list.filter((a) => !a.startsWith('127.'));
  if (peer && peer.startsWith('127.')) return list.find((a) => a.startsWith('127.')) || external[0];
  if (!external.length) return list[0];
  if (!peer) return external[0];
  let best = external[0];
  let bestBits = -1;
  for (const a of external) {
    const x = (toInt(a) ^ toInt(peer)) >>> 0;
    const bits = x === 0 ? 32 : Math.clz32(x);
    if (bits > bestBits) { best = a; bestBits = bits; }
  }
  return best;
}
