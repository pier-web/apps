// Сквозная проверка клиента против настоящего координатора на Go (локальный
// вариант, SQLite, демо-площадки): регистрация места, сборка заказа движком
// Packplace через remote.js, состояние на сервере. Без Go тест пропускается.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRig } from './packplace-rig.mjs';
import { memoryStore } from '../src/packplace/store.js';
import { openRemoteCoordinator, httpTransport } from '../src/packplace/remote.js';
import { DEMO_PRODUCTS, demoKiz } from '../src/packplace/demo.js';

let go = true;
try { execFileSync('go', ['version'], { stdio: 'ignore' }); } catch { go = false; }

test('remote.js against the Go coordinator (local variant): register, pack, server state', { skip: !go && 'go is not installed', timeout: 300000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pp-e2e-'));
  const bin = join(dir, 'packplace');
  execFileSync('go', ['build', '-o', bin, './cmd/packplace'], { cwd: new URL('../server/packplace/', import.meta.url).pathname, stdio: 'inherit' });
  const port = 17000 + Math.floor(Math.random() * 2000);
  const token = 'pier-local-token-0123456789';
  const server = spawn(bin, ['serve', '--local', '--listen', `127.0.0.1:${port}`, '--db', join(dir, 'pp.db'), '--token', token], {
    env: { ...process.env, PACKPLACE_DEMO: '1', PACKPLACE_LICENSE: 'off', PACKPLACE_KEY_DIR: dir }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = '';
  server.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* стартует */ } await new Promise((r) => setTimeout(r, 100)); }
    const owner = httpTransport(fetch, base, () => token);
    await owner('POST', '/v1/orgs', { name: 'E2E', inn: '7700000000', adminName: 'Admin' });
    const { code } = await owner('POST', '/v1/registration-codes', {});
    const reg = await httpTransport(fetch, base, () => null)('POST', '/v1/register', { code, name: 'Стол 1' });
    assert.ok(reg.token && reg.orgKey && reg.workstationId);
    await owner('POST', '/v1/sync-now', {});
    const client = await openRemoteCoordinator({ request: httpTransport(fetch, base, () => reg.token), store: memoryStore(), batchSize: 0 });
    await client.pollOnce();
    assert.ok(Object.keys(client.state.orders).length > 0, 'demo orders on the server');
    const rig = await makeRig({ workstation: reg.workstationId, client, orgKey: reg.orgKey });
    await rig.start();
    const mug = DEMO_PRODUCTS[3];
    await rig.scan(mug.barcode);
    assert.equal(rig.state, 'verify_label', JSON.stringify(rig.signals.at(-1)?.reason));
    const sticker = client.order(rig.ctx.orderId).stickerCode;
    await rig.scan(sticker);
    assert.equal(rig.engine.instance.status, 'done');
    await client.pollOnce();
    assert.equal(client.state.orders[rig.engine.instance.ctx.orderId].status, 'assembled');
    // Маркированный товар: КИЗ проверяет сервер.
    await rig.start();
    await rig.scan(DEMO_PRODUCTS[0].barcode);
    assert.equal(rig.state, 'await_kiz');
    await rig.scan(demoKiz().find((k) => k.product === DEMO_PRODUCTS[0].barcode).code);
    assert.ok(['verify_label', 'kiz_unavailable'].includes(rig.state), rig.state);
  } finally {
    server.kill();
    rmSync(dir, { recursive: true, force: true });
    if (process.exitCode) console.error(log.slice(-2000));
  }
});
