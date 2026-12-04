// «Сервер» координатора в памяти для тестов клиента remote.js: эталонный
// coordinator.js за тем же REST-контрактом, что server/packplace/API.md.
// down = true — сеть упала: вызов не доходит вовсе (как обрыв), а не 5xx.

import { CoordError } from '../src/packplace/coordinator.js';

export function fakeServer(coordinator) {
  const tokens = new Map();     // token → workstation
  const events = [];
  let nextEvent = 1;
  const calls = [];
  coordinator.subscribe((e) => { if (e.type !== 'changed' && e.type !== 'synced') events.push({ id: nextEvent++, type: e.type, data: e }); });
  const server = {
    down: false,
    calls,
    token(workstation) { const t = `tok-${workstation}`; tokens.set(t, workstation); return t; },
    transport(token) {
      return async (method, path, body) => {
        if (server.down) throw Object.assign(new Error('net.unreachable'), { network: true });
        const ws = tokens.get(token);
        if (!ws) throw new CoordError('auth.required');
        calls.push(`${method} ${path}`);
        const b = JSON.parse(JSON.stringify(body ?? {}));
        const m = (re) => re.exec(path);
        let r;
        if (method === 'GET' && path === '/v1/state') {
          const s = coordinator.state;
          const heads = Object.fromEntries(Object.entries(s.heads).filter(([k]) => k.startsWith(`${ws}/`)).map(([k, v]) => [k.slice(ws.length + 1), v]));
          return JSON.parse(JSON.stringify({ ...s, heads, status: coordinator.status }));
        }
        if (method === 'GET' && (r = m(/^\/v1\/events\?after=(\d+)$/))) return events.filter((e) => e.id > Number(r[1]));
        if (method === 'POST' && path === '/v1/leases/match') return coordinator.matchAndLease({ ...b, workstation: ws });
        if (method === 'POST' && path === '/v1/leases/next') return coordinator.leaseNext({ ...b, workstation: ws });
        if (method === 'POST' && path === '/v1/leases/batch') return coordinator.leaseBatch({ ...b, workstation: ws });
        if (method === 'POST' && (r = m(/^\/v1\/leases\/([^/]+)\/renew$/))) return coordinator.renew({ leaseId: decodeURIComponent(r[1]) });
        if (method === 'POST' && (r = m(/^\/v1\/leases\/([^/]+)\/release$/))) return coordinator.release({ ...b, leaseId: decodeURIComponent(r[1]) });
        if (method === 'POST' && (r = m(/^\/v1\/orders\/([^/]+)\/(items|kiz|sticker-printed|complete|review)$/))) {
          const orderId = decodeURIComponent(r[1]);
          const fn = { items: 'addItem', kiz: 'attachKiz', 'sticker-printed': 'markStickerPrinted', complete: 'complete', review: 'resolveReview' }[r[2]];
          return coordinator[fn]({ ...b, orderId });
        }
        if (method === 'GET' && (r = m(/^\/v1\/orders\/([^/]+)\/sticker$/))) return coordinator.sticker(decodeURIComponent(r[1]));
        if (method === 'POST' && (r = m(/^\/v1\/journal\/([^/]+)$/))) {
          const recs = b.records || [];
          const last = recs[recs.length - 1];
          return coordinator.acceptHead({ workstation: ws, shift: decodeURIComponent(r[1]), hash: last?.hash, count: last?.seq || 0 });
        }
        if (method === 'POST' && path === '/v1/supplies') return coordinator.createSupply(b.marketplace);
        if (method === 'POST' && path === '/v1/sync-now') { await coordinator.sync(); return { ok: true }; }
        throw new CoordError('http.404');
      };
    },
  };
  return server;
}
