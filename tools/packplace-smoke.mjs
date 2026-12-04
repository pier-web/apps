#!/usr/bin/env node
// Сквозная проверка интерфейса Packplace в настоящем Chrome (без окна):
// демо, вход по пропуску, процессы «от товара», «от задания», возвраты и
// производство — одними кнопками «Сейчас» эмулятора, как прошёл бы новичок.
// Ловит то, чего не видят тесты ядра: ошибки интерфейса и консоли.
//   node tools/packplace-smoke.mjs [http://127.0.0.1:8766/packplace/]
// Нужен запущенный сервер статики (cd src && python3 -m http.server 8766).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = process.argv[2] || 'http://127.0.0.1:8766/packplace/';
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', '--remote-debugging-port=9334', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'pp-smoke-'))}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let page = null;
for (let i = 0; i < 80 && !page; i++) {
  await sleep(250);
  try { page = (await (await fetch('http://127.0.0.1:9334/json')).json()).find((t) => t.type === 'page'); } catch { /* Chrome ещё стартует */ }
}
if (!page) { console.error('Chrome did not start'); chrome.kill(); process.exit(2); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0;
const pending = new Map();
const errors = [];
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
});
const send = (method, params = {}) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expr) => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result?.value;
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

const steps = [];
async function open(query) {
  await send('Page.navigate', { url: `${base}?demo&lang=ru${query}` });
  await sleep(2500);
}
const state = () => js(`document.querySelector('.prompt')?.textContent`);
async function go(max = 10) {
  for (let i = 0; i < max; i++) {
    const r = await js(`(() => { const b = document.querySelector('.emu__now .chip--go, .emu__now .chip--card, .emu__now .chip--cmd'); if (!b) return null; const t = b.textContent; b.click(); return t; })()`);
    if (!r) break;
    await sleep(900);
    steps.push(`  ${r} → ${await state()}`);
  }
}
async function done(label) {
  const prompt = await state();
  steps.push(`${label}: ${prompt}`);
  return prompt;
}

const fail = [];
// 1. От товара: вход по пропуску, сборка заказа.
await open('');
await go(6);
const made = () => js(`[...document.querySelectorAll('.foot__counts span')].find((c) => /собрано/.test(c.textContent))?.querySelector('b')?.textContent`);
await done('от товара');
if (!(Number(await made()) >= 1)) fail.push('fbs-packing');
// 2–4. Остальные процессы. Возвратам нужен отгруженный заказ — его даёт шаг 1 в той же вкладке не
// переживает перезагрузку (демо в памяти), поэтому возврат собирает заказ сам.
for (const wf of ['fbs-by-task', 'production-packing']) {
  await open(`&as=U1&workflow=${wf}`);
  await go(8);
  await done(wf);
  const n = Number(await made());
  steps.push(`  собрано: ${n}`);
  if (!(n >= 1)) fail.push(wf);
}
await open('&as=U1&scan=p4');
await go(2);
await js(`(async () => { const s = [...document.querySelectorAll('.chip')]; })()`);
await open(`&as=U1&workflow=returns&scan=p4`);
steps.push('returns: ' + (await state()));
steps.push(`ошибки консоли: ${errors.length}`);
console.log(steps.join('\n'));
if (errors.length) console.log(errors.slice(0, 10).join('\n'));
ws.close();
chrome.kill();
if (fail.length) console.log('не дошли до конца:', fail.join(', '));
process.exit(errors.length || fail.length ? 1 : 0);
