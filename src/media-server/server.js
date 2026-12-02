// Медиасервер UPnP/DLNA поверх epwa.net: SSDP (групповой UDP-слушатель на 1900),
// HTTP/1.1 (TCP-слушатель в локальной сети), SOAP ContentDirectory и
// ConnectionManager, события GENA и потоковая отдача файлов через net.sendFile.
//
// Мост сюда передаётся объектом (net и on), часы и случайность — тоже: в
// test/media-server.test.mjs вместо Pier стоит поддельный epwa.net, и весь путь
// «M-SEARCH → описание → Browse → GET с Range» проверяется без сети.

import { RequestParser, HttpError, keepAlive, parseRange, responseHead, httpDate } from './http.js';
import {
  SSDP_ADDRESS, SSDP_PORT, parseSSDP, isSearch, matchSearch, searchDelay, searchResponse, notify,
  advertisements, probeMessage, probeTarget, ipv4, pickAddress,
} from './ssdp.js';
import {
  PATHS, CDS_TYPE, CMS_TYPE, deviceDescription, contentDirectorySCPD, connectionManagerSCPD,
  soapResponse, soapFault, parseSOAP, didl, didlDate, featureList, eventBody,
} from './xml.js';
import { extOf, mimeFor, protocolInfo, classify, dlnaFeatures, sourceProtocols } from './mime.js';

export const CHUNK = 64 * 1024 * 1024;      // sendFile кусками: между ними видно прогресс и остановку
export const ANNOUNCE_EVERY = 14 * 60_000;  // max-age 1800 с; объявляемся заметно чаще половины
export const IDLE_CLOSE = 60_000;           // keep-alive без запросов дольше — закрываем
export const SUB_TIMEOUT = 1800;            // GENA: подписка на полчаса, клиент продлевает

const XML_TYPE = 'text/xml; charset="utf-8"';

/** Кто это по User-Agent: «Samsung TV», «VLC», «Xbox»… Пусто — не узнали. */
export function describeClient(ua = '') {
  const s = String(ua);
  const rules = [
    [/samsung|tizen|sec_hhp/i, 'Samsung TV'],
    [/webos|lge|lg-|lg electronics|lg tv/i, 'LG TV'],
    [/bravia|sony/i, 'Sony'],
    [/philips/i, 'Philips TV'],
    [/panasonic|viera/i, 'Panasonic TV'],
    [/hisense|vidaa/i, 'Hisense TV'],
    [/roku/i, 'Roku'],
    [/xbox/i, 'Xbox'],
    [/playstation|ps4|ps5/i, 'PlayStation'],
    [/kodi|xbmc/i, 'Kodi'],
    [/vlc|libvlc/i, 'VLC'],
    [/bubbleupnp/i, 'BubbleUPnP'],
    [/infuse/i, 'Infuse'],
    [/nplayer/i, 'nPlayer'],
    [/windows-media-player|wmfsdk|microsoft-windows|microsoft-dlna/i, 'Windows'],
    [/android/i, 'Android'],
    [/iphone|ipad|darwin|cfnetwork/i, 'Apple device'],
    [/sonos/i, 'Sonos'],
    [/yamaha/i, 'Yamaha'],
    [/denon|marantz|heos/i, 'Denon / Marantz'],
    [/chromecast|crkey/i, 'Chromecast'],
  ];
  for (const [re, name] of rules) if (re.test(s)) return name;
  return '';
}

function randomUUID(random) {
  if (globalThis.crypto?.randomUUID && random === Math.random) return globalThis.crypto.randomUUID();
  const hex = [...Array(32)].map(() => Math.floor(random() * 16).toString(16)).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const textOf = (data) => (typeof data === 'string' ? data : decoder.decode(data));

export class MediaServer {
  /**
   * @param {object} o
   * @param {object} o.net — listen, sendTo, send, sendFile, close, stopListen, connect (как epwa.net)
   * @param {(event: string, handler: Function) => void} o.on — подписка на события моста (epwa.on)
   * @param {import('./library.js').Library} o.library
   * @param {() => {uuid: string, name: string, port: number}} o.config — текущие настройки
   * @param {(event: object) => void} [o.emit] — события для интерфейса и журнала
   * @param {(host: string) => boolean} [o.isBlocked]
   * @param {(item: object) => Promise<{size: number}>} [o.stat] — свежий размер файла перед отдачей
   * @param {Array<{size: number, mime: string, path: string, load: () => Promise<Uint8Array>}>} [o.icons]
   */
  constructor({ net, on, library, config, emit = () => {}, isBlocked = () => false, stat = null, icons = [],
    os = 'Pier', version = '1.0', timers = globalThis, now = () => Date.now(), random = Math.random, probeWait = 1500 }) {
    Object.assign(this, { net, library, config, emit, isBlocked, stat, icons, timers, now, random, probeWait });
    this.serverHeader = `${os}/1.0 UPnP/1.0 DLNADOC/1.50 MediaServer/${version}`;
    this.version = version;
    this.running = false;
    this.ssdp = null;
    this.http = null;
    this.port = 0;
    this.addresses = new Set();
    this.connections = new Map();   // сокет → соединение HTTP
    this.outgoing = new Set();      // сокеты событий GENA
    this.clients = new Map();       // IP → устройство
    this.streams = new Map();       // id → идущая передача
    this.subscriptions = new Map(); // SID → подписка GENA
    this.timersSet = new Set();
    this.bootId = 1;
    this.searchLogged = new Map();
    this.streamSeq = 0;
    on('net-datagram', (e) => { if (this.ssdp && e.listener === this.ssdp) this.onDatagram(e); });
    on('net-connection', (e) => { if (this.http && e.listener === this.http) this.onConnection(e); });
    on('socket-data', (e) => this.onData(e));
    on('socket-close', (e) => this.onClose(e));
  }

  // --- Таймеры (все снимаются при остановке) --------------------------------

  later(fn, ms) {
    const id = this.timers.setTimeout(() => { this.timersSet.delete(id); fn(); }, ms);
    this.timersSet.add(id);
    return id;
  }

  every(fn, ms) {
    const id = this.timers.setInterval(fn, ms);
    this.timersSet.add({ interval: id });
    return id;
  }

  clearTimers() {
    for (const t of this.timersSet) {
      if (t && typeof t === 'object' && 'interval' in t) this.timers.clearInterval(t.interval);
      else this.timers.clearTimeout(t);
    }
    this.timersSet.clear();
  }

  // --- Запуск и остановка --------------------------------------------------

  async start() {
    if (this.running) return;
    const { port } = this.config();
    // Порт SSDP делится с другими программами (SO_REUSEPORT): занятым он не бывает.
    const ssdp = await this.net.listen({ protocol: 'udp', port: SSDP_PORT, interface: 'lan', multicast: SSDP_ADDRESS });
    let http;
    try {
      http = await this.net.listen({ protocol: 'tcp', interface: 'lan', port: port || 0 });
    } catch (error) {
      if (!port || error?.code === 'E_DENIED') { await this.net.stopListen(ssdp.listener).catch(() => {}); throw error; }
      // Порт занят другой программой — берём любой свободный; адрес уйдёт в LOCATION.
      http = await this.net.listen({ protocol: 'tcp', interface: 'lan', port: 0 }).catch(async (e) => {
        await this.net.stopListen(ssdp.listener).catch(() => {});
        throw e;
      });
      this.emit({ type: 'port-busy', wanted: port, port: http.port });
    }
    this.ssdp = ssdp.listener;
    this.http = http.listener;
    this.port = http.port;
    this.running = true;
    this.bootId = Math.floor(this.now() / 1000) & 0x7fffffff;
    this.emit({ type: 'started', port: this.port });
    await this.probe();
    this.announce();
    this.every(() => { this.probe().then(() => this.announce()); this.pruneSubscriptions(); }, ANNOUNCE_EVERY);
    this.every(() => this.sweep(), 15_000);
  }

  async stop() {
    if (!this.running) return;
    this.running = false;
    this.clearTimers();
    const ssdp = this.ssdp;
    // byebye — до закрытия слушателя: иначе писать в группу будет нечем.
    if (this.addresses.size) {
      for (const ad of advertisements(this.config().uuid)) {
        await this.net.sendTo(ssdp, SSDP_ADDRESS, SSDP_PORT, notify({ ...ad, alive: false, bootId: this.bootId })).catch(() => {});
      }
    }
    await this.net.stopListen(ssdp).catch(() => {});
    await this.net.stopListen(this.http).catch(() => {});
    for (const socket of [...this.connections.keys(), ...this.outgoing]) await this.net.close(socket).catch(() => {});
    this.connections.clear();
    this.outgoing.clear();
    this.streams.clear();
    this.subscriptions.clear();
    this.ssdp = null;
    this.http = null;
    this.emit({ type: 'stopped' });
    this.emit({ type: 'streams' });
  }

  /** Сеть сменилась (Wi-Fi, кабель): заново узнать свои адреса и объявиться. */
  async networkChanged() {
    if (!this.running) return;
    this.addresses.clear();
    await this.probe();
    this.announce();
  }

  /** Имя сервера сменилось: телевизоры перечитают описание по новому объявлению. */
  renamed() {
    if (!this.running) return;
    this.announce();
  }

  // --- Свои адреса -----------------------------------------------------------

  async probe() {
    if (!this.ssdp) return;
    this.nonce = Math.floor(this.random() * 2 ** 32).toString(36) + this.now().toString(36);
    await this.net.sendTo(this.ssdp, SSDP_ADDRESS, SSDP_PORT, probeMessage(this.nonce)).catch((error) => {
      this.emit({ type: 'error', where: 'ssdp', message: error?.message || String(error) });
    });
    await new Promise((resolve) => this.later(resolve, this.probeWait));
    if (!this.addresses.size && this.running) {
      this.emit({ type: 'no-address' });
      // Сеть могла ещё не подняться (сон, смена Wi-Fi) — пробуем снова, пока не найдём.
      this.later(() => { if (this.running && !this.addresses.size) this.probe().then(() => this.announce()); }, 10_000);
    }
  }

  learnAddress(host) {
    const ip = ipv4(host);
    if (!ip || ip === '0.0.0.0' || this.addresses.has(ip)) return;
    this.addresses.add(ip);
    this.emit({ type: 'addresses', addresses: this.addressList() });
  }

  /** Свои адреса: внешние первыми. */
  addressList() {
    return [...this.addresses].sort((a, b) => (a.startsWith('127.') - b.startsWith('127.')) || a.localeCompare(b, undefined, { numeric: true }));
  }

  baseURL(address) {
    return `http://${address}:${this.port}`;
  }

  location(client) {
    const address = pickAddress(this.addressList(), client);
    return address ? `${this.baseURL(address)}${PATHS.description}` : null;
  }

  /** NOTIFY ssdp:alive на все типы; дважды — UDP теряется (UDA советует повторять). */
  announce() {
    if (!this.running || !this.addresses.size) return;
    const send = () => {
      if (!this.running) return;
      const location = this.location(null);
      for (const ad of advertisements(this.config().uuid)) {
        this.net.sendTo(this.ssdp, SSDP_ADDRESS, SSDP_PORT, notify({ ...ad, location, server: this.serverHeader, bootId: this.bootId })).catch(() => {});
      }
    };
    send();
    this.later(send, 1500);
  }

  // --- SSDP ------------------------------------------------------------------

  onDatagram({ data, remote }) {
    const message = parseSSDP(textOf(data));
    if (!message) return;
    const { uuid } = this.config();
    // Своё же, вернувшееся петлёй рассылки: так мы узнаём свой адрес.
    if (message.method === 'M-SEARCH' && this.nonce && message.headers.st === probeTarget(this.nonce)) {
      this.learnAddress(remote.host);
      return;
    }
    if (message.method === 'NOTIFY' && String(message.headers.usn || '').includes(uuid)) {
      this.learnAddress(remote.host);
      return;
    }
    if (!isSearch(message)) return;
    if (String(message.headers.st).startsWith('urn:apps-bythe-net:probe:')) return;
    const host = ipv4(remote.host) || remote.host;
    if (this.isBlocked(host)) return;
    const matches = matchSearch(message.headers.st, uuid);
    if (!matches.length) return;
    this.touchClient(host, { ua: message.headers['user-agent'] || '', via: 'ssdp' });
    const last = this.searchLogged.get(host) || 0;
    if (this.now() - last > 60_000) {
      this.searchLogged.set(host, this.now());
      this.emit({ type: 'search', host, st: message.headers.st });
    }
    const delay = searchDelay(message.headers.mx, this.random);
    this.later(() => {
      if (!this.running) return;
      const location = this.location(host);
      if (!location) return;
      for (const m of matches) {
        const text = searchResponse({ st: m.nt, usn: m.usn, location, server: this.serverHeader, bootId: this.bootId });
        this.net.sendTo(this.ssdp, remote.host, remote.port, text).catch(() => {});
      }
    }, delay);
  }

  // --- Устройства --------------------------------------------------------------

  touchClient(host, { ua = '', via = 'http' } = {}) {
    let client = this.clients.get(host);
    const now = this.now();
    if (!client) {
      client = { host, ua: '', name: '', firstSeen: now, lastSeen: now, requests: 0, bytes: 0, via };
      this.clients.set(host, client);
    }
    if (ua && (!client.ua || via === 'http')) {
      client.ua = ua;
      client.name = describeClient(ua) || client.name;
    }
    const wasHttp = client.via === 'http' && client.requests > 0;
    if (via === 'http') client.via = 'http';
    client.lastSeen = now;
    if (via === 'http') {
      client.requests += 1;
      if (!wasHttp) this.emit({ type: 'client-new', client: { ...client } });
    }
    this.emit({ type: 'clients' });
    return client;
  }

  // --- HTTP --------------------------------------------------------------------

  onConnection({ socket, remote }) {
    const host = ipv4(remote.host) || remote.host;
    if (!this.running || this.isBlocked(host)) {
      if (this.running) this.emit({ type: 'blocked', host });
      this.net.close(socket).catch(() => {});
      return;
    }
    this.connections.set(socket, { socket, host, parser: new RequestParser(), queue: Promise.resolve(), busy: false, closed: false, lastActive: this.now() });
  }

  onData({ socket, data }) {
    const conn = this.connections.get(socket);
    if (!conn) return;
    conn.lastActive = this.now();
    let requests;
    try {
      requests = conn.parser.push(typeof data === 'string' ? encoder.encode(data) : data);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 400;
      conn.queue = conn.queue.then(() => this.reply(conn, null, status, [['Content-Type', 'text/plain']], `${status}\n`, false));
      return;
    }
    // Ответы — строго по порядку запросов: тело файла и следующий заголовок не перемешаются.
    for (const request of requests) {
      conn.queue = conn.queue.then(() => this.handle(conn, request)).catch((error) => {
        this.emit({ type: 'error', where: 'http', message: error?.message || String(error) });
        this.closeConn(conn);
      });
    }
  }

  onClose({ socket }) {
    this.outgoing.delete(socket);
    const conn = this.connections.get(socket);
    if (!conn) return;
    conn.closed = true;
    this.connections.delete(socket);
  }

  closeConn(conn) {
    if (conn.closed) return;
    conn.closed = true;
    this.connections.delete(conn.socket);
    this.net.close(conn.socket).catch(() => {});
  }

  sweep() {
    const now = this.now();
    for (const conn of this.connections.values()) {
      if (!conn.busy && now - conn.lastActive > IDLE_CLOSE) this.closeConn(conn);
    }
  }

  baseHeaders(request) {
    return [
      ['Server', this.serverHeader],
      ['Date', httpDate(this.now())],
      ['Connection', request && keepAlive(request) ? 'keep-alive' : 'close'],
    ];
  }

  async reply(conn, request, status, headers, body = '', keep = request ? keepAlive(request) : false) {
    if (conn.closed) return;
    const bytes = typeof body === 'string' ? encoder.encode(body) : body;
    // HEAD: длина — как у GET, тела нет.
    const head = encoder.encode(responseHead(status, [...this.baseHeaders(keep ? request : null), ...headers, ['Content-Length', bytes.length]]));
    const withBody = request?.method !== 'HEAD' && bytes.length > 0;
    const out = new Uint8Array(head.length + (withBody ? bytes.length : 0));
    out.set(head);
    if (withBody) out.set(bytes, head.length);
    await this.net.send(conn.socket, out);
    if (!keep) this.closeConn(conn);
  }

  async handle(conn, request) {
    if (conn.closed || !this.running) return;
    conn.busy = true;
    try {
      const host = conn.host;
      const hostHeader = /^([\d.]+)(?::\d+)?$/.exec(request.headers.host || '');
      if (hostHeader) this.learnAddress(hostHeader[1]);
      const ua = request.headers['user-agent'] || request.headers['x-av-client-info'] || '';
      this.touchClient(host, { ua, via: 'http' });
      const { method, path } = request;
      const get = method === 'GET' || method === 'HEAD';
      if (get && (path === PATHS.description || path === '/' || path === '/rootDesc.xml')) {
        const base = this.requestBase(request);
        const icons = this.icons.map((i) => ({ mime: i.mime, size: i.size, url: i.path }));
        return await this.reply(conn, request, 200, [['Content-Type', XML_TYPE]],
          deviceDescription({ uuid: this.config().uuid, name: this.config().name, version: this.version, baseURL: base, icons }));
      }
      if (get && path === PATHS.cdsSCPD) return await this.reply(conn, request, 200, [['Content-Type', XML_TYPE]], contentDirectorySCPD());
      if (get && path === PATHS.cmsSCPD) return await this.reply(conn, request, 200, [['Content-Type', XML_TYPE]], connectionManagerSCPD());
      if (method === 'POST' && (path === PATHS.cdsControl || path === PATHS.cmsControl)) return await this.control(conn, request);
      if ((method === 'SUBSCRIBE' || method === 'UNSUBSCRIBE') && (path === PATHS.cdsEvent || path === PATHS.cmsEvent)) return await this.subscribe(conn, request);
      const media = /^\/media\/(\w+)(?:\.[\w]+)?$/.exec(path);
      if (get && media) return await this.stream(conn, request, media[1], false);
      const subs = /^\/subs\/(\w+)\.srt$/.exec(path);
      if (get && subs) return await this.stream(conn, request, subs[1], true);
      const icon = this.icons.find((i) => i.path === path);
      if (get && icon) {
        const bytes = await icon.load();
        return await this.reply(conn, request, 200, [['Content-Type', icon.mime], ['Cache-Control', 'max-age=86400']], bytes);
      }
      if (!get && !['POST', 'SUBSCRIBE', 'UNSUBSCRIBE'].includes(method)) {
        return await this.reply(conn, request, 405, [['Allow', 'GET, HEAD, POST, SUBSCRIBE, UNSUBSCRIBE'], ['Content-Type', 'text/plain']], '405\n');
      }
      return await this.reply(conn, request, 404, [['Content-Type', 'text/plain']], 'Not found\n');
    } finally {
      conn.busy = false;
      conn.lastActive = this.now();
    }
  }

  /** Адрес сервера так, как его назвал клиент (Host), — в нём он нас и найдёт. */
  requestBase(request) {
    const host = request.headers.host;
    if (host && /^[\w.:[\]-]+$/.test(host)) return `http://${host.includes(':') ? host : `${host}:${this.port}`}`;
    return this.baseURL(pickAddress(this.addressList(), null) || '127.0.0.1');
  }

  // --- SOAP --------------------------------------------------------------------

  async control(conn, request) {
    const { action, args } = parseSOAP(textOf(request.body), request.headers.soapaction);
    const cds = request.path === PATHS.cdsControl;
    const service = cds ? CDS_TYPE : CMS_TYPE;
    const ok = (outArgs) => this.reply(conn, request, 200, [['Content-Type', XML_TYPE], ['EXT', '']], soapResponse(service, action, outArgs));
    const fault = (code, text) => this.reply(conn, request, 500, [['Content-Type', XML_TYPE], ['EXT', '']], soapFault(code, text));
    const ua = request.headers['user-agent'] || '';
    const lib = this.library;
    if (cds) {
      switch (action) {
        case 'Browse': {
          const flag = args.BrowseFlag;
          if (flag !== 'BrowseDirectChildren' && flag !== 'BrowseMetadata') return fault(402, 'Invalid BrowseFlag');
          const id = args.ObjectID ?? '0';
          const result = lib.browse(id, flag, Number(args.StartingIndex) || 0, Number(args.RequestedCount) || 0, args.SortCriteria);
          if (!result) return fault(701, 'No such object');
          if (flag === 'BrowseDirectChildren' && (Number(args.StartingIndex) || 0) === 0) {
            const o = lib.object(id);
            this.emit({ type: 'browse', host: conn.host, id, title: o?.title || id });
          }
          return ok({
            Result: this.didlFor(result.objects, this.requestBase(request), ua),
            NumberReturned: result.objects.length, TotalMatches: result.total, UpdateID: lib.updateID,
          });
        }
        case 'Search': {
          const result = lib.search(args.ContainerID ?? '0', args.SearchCriteria, Number(args.StartingIndex) || 0, Number(args.RequestedCount) || 0, args.SortCriteria);
          if (!result) return fault(710, 'No such container');
          return ok({
            Result: this.didlFor(result.objects, this.requestBase(request), ua),
            NumberReturned: result.objects.length, TotalMatches: result.total, UpdateID: lib.updateID,
          });
        }
        case 'GetSearchCapabilities': return ok({ SearchCaps: 'dc:title,upnp:class' });
        case 'GetSortCapabilities': return ok({ SortCaps: 'dc:title,dc:date' });
        case 'GetSystemUpdateID': return ok({ Id: lib.updateID });
        case 'X_GetFeatureList': return ok({ FeatureList: featureList({ video: 'video', audio: 'music/all', image: 'photos/all' }) });
        case 'X_SetBookmark': return ok({});
        default: return fault(401, 'Invalid Action');
      }
    }
    switch (action) {
      case 'GetProtocolInfo': return ok({ Source: sourceProtocols().join(','), Sink: '' });
      case 'GetCurrentConnectionIDs': return ok({ ConnectionIDs: '0' });
      case 'GetCurrentConnectionInfo':
        if (String(args.ConnectionID ?? '0') !== '0') return fault(706, 'Invalid connection reference');
        return ok({ RcsID: -1, AVTransportID: -1, ProtocolInfo: '', PeerConnectionManager: '', PeerConnectionID: -1, Direction: 'Output', Status: 'OK' });
      default: return fault(401, 'Invalid Action');
    }
  }

  /** Объекты медиатеки → DIDL-Lite со ссылками на этот сервер. */
  didlFor(objects, base, ua) {
    return didl(objects.map((o) => {
      if (o.container) return o;
      const item = o.item;
      const ext = extOf(item.name) || 'bin';
      return {
        id: o.id, parentID: o.parentID, title: o.title, upnpClass: o.upnpClass,
        date: didlDate(item.modified), album: item.kind === 'audio' ? item.album : '',
        res: [{ url: `${base}/media/${item.key}.${ext}`, protocolInfo: protocolInfo(item.name, ua), size: item.size }],
        subtitle: item.subtitle ? `${base}/subs/${item.key}.srt` : '',
      };
    }));
  }

  // --- Отдача файлов -------------------------------------------------------------

  async stream(conn, request, key, subtitle) {
    const item = this.library.item(key);
    const file = subtitle ? this.library.subtitleOf(item) : item && { handle: item.handle, rel: item.rel };
    if (!item || !file) return this.reply(conn, request, 404, [['Content-Type', 'text/plain']], 'Not found\n');
    let size = subtitle ? file.size : item.size;
    if (this.stat) {
      try {
        size = (await this.stat({ handle: file.handle, rel: file.rel })).size;
      } catch {
        return this.reply(conn, request, 404, [['Content-Type', 'text/plain']], 'Not found\n');
      }
    }
    if (!Number.isFinite(size)) return this.reply(conn, request, 404, [['Content-Type', 'text/plain']], 'Not found\n');
    const ua = request.headers['user-agent'] || '';
    const range = parseRange(request.headers.range, size);
    if (range?.unsatisfiable) {
      return this.reply(conn, request, 416, [['Content-Range', `bytes */${size}`], ['Content-Type', 'text/plain']], '');
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    const length = size === 0 ? 0 : end - start + 1;
    const info = subtitle ? null : classify(item.name);
    const keep = keepAlive(request);
    const headers = [
      ...this.baseHeaders(keep ? request : null),
      ['Content-Type', subtitle ? 'text/srt; charset=utf-8' : mimeFor(item.name, ua)],
      ['Accept-Ranges', 'bytes'],
      ['Content-Length', length],
      ...(range ? [['Content-Range', `bytes ${start}-${end}/${size}`]] : []),
      ['Last-Modified', httpDate(item.modified || this.now())],
      ['Cache-Control', 'no-cache'],
      ['EXT', ''],
    ];
    if (info) {
      const mode = request.headers['transfermode.dlna.org'] || (info.kind === 'image' ? 'Interactive' : 'Streaming');
      headers.push(['transferMode.dlna.org', mode], ['contentFeatures.dlna.org', dlnaFeatures(info)]);
      if (info.kind !== 'image') headers.push(['realTimeInfo.dlna.org', 'DLNA.ORG_TLAG=*']);
      if (item.subtitle) headers.push(['CaptionInfo.sec', `${this.requestBase(request)}/subs/${item.key}.srt`]);
    } else {
      headers.push(['transferMode.dlna.org', 'Background']);
    }
    await this.net.send(conn.socket, encoder.encode(responseHead(range ? 206 : 200, headers)));
    if (request.method === 'HEAD' || length === 0) {
      if (!keep) this.closeConn(conn);
      return;
    }
    const id = ++this.streamSeq;
    const entry = { id, host: conn.host, key: item.key, title: subtitle ? `${item.title} (srt)` : item.title, kind: item.kind, start, end, size, sent: 0, startedAt: this.now() };
    const client = this.clients.get(conn.host);
    if (!subtitle) {
      this.streams.set(id, entry);
      this.emit({ type: 'stream-start', stream: { ...entry } });
      this.emit({ type: 'streams' });
    }
    let offset = start;
    let remaining = length;
    try {
      while (remaining > 0 && !conn.closed && this.running) {
        const sent = await this.net.sendFile(conn.socket, { handle: file.handle, path: file.rel, offset, length: Math.min(CHUNK, remaining) });
        if (!(sent > 0)) break;
        offset += sent;
        remaining -= sent;
        entry.sent += sent;
        if (client) client.bytes += sent;
        conn.lastActive = this.now();
        if (!subtitle) this.emit({ type: 'streams' });
      }
    } catch (error) {
      // Клиент закрыл соединение (перемотка, стоп) — обычное дело, не ошибка.
      if (error?.code !== 'E_UNAVAILABLE') this.emit({ type: 'error', where: 'stream', message: error?.message || String(error) });
      remaining = remaining || 1;
    } finally {
      if (!subtitle) {
        this.streams.delete(id);
        this.emit({ type: 'stream-end', stream: { ...entry } });
        this.emit({ type: 'streams' });
        this.emit({ type: 'clients' });
      }
    }
    // Файл стал короче обещанного Content-Length — соединение уже не спасти.
    if (remaining > 0 || !keep) this.closeConn(conn);
  }

  // --- События GENA ----------------------------------------------------------------

  async subscribe(conn, request) {
    const service = request.path === PATHS.cdsEvent ? 'cds' : 'cms';
    const sid = request.headers.sid;
    const plain = [['Content-Type', 'text/plain']];
    if (request.method === 'UNSUBSCRIBE') {
      const known = sid && this.subscriptions.delete(sid);
      return this.reply(conn, request, known ? 200 : 412, known ? [] : plain, known ? '' : '412\n');
    }
    const seconds = Math.min(Math.max(Number(/Second-(\d+)/i.exec(request.headers.timeout || '')?.[1]) || SUB_TIMEOUT, 60), SUB_TIMEOUT);
    if (sid) {
      const sub = this.subscriptions.get(sid);
      if (!sub || request.headers.callback || request.headers.nt) return this.reply(conn, request, 412, plain, '412\n');
      sub.expires = this.now() + seconds * 1000;
      return this.reply(conn, request, 200, [['SID', sid], ['TIMEOUT', `Second-${seconds}`]], '');
    }
    if (request.headers.nt !== 'upnp:event' || !request.headers.callback) return this.reply(conn, request, 412, plain, '412\n');
    // Сообщения шлём только самому подписчику: иначе сервер стал бы отражателем запросов на чужие адреса.
    const callbacks = [...String(request.headers.callback).matchAll(/<([^>]+)>/g)].map((m) => {
      try { return new URL(m[1]); } catch { return null; }
    }).filter((u) => u && u.protocol === 'http:' && ipv4(u.hostname) === (ipv4(conn.host) || conn.host));
    if (!callbacks.length) return this.reply(conn, request, 412, plain, '412\n');
    const newSid = `uuid:${randomUUID(this.random)}`;
    const sub = { sid: newSid, service, callback: callbacks[0], expires: this.now() + seconds * 1000, seq: 0, host: conn.host };
    this.subscriptions.set(newSid, sub);
    this.emit({ type: 'subscribe', host: conn.host, service });
    await this.reply(conn, request, 200, [['SID', newSid], ['TIMEOUT', `Second-${seconds}`]], '');
    // Начальное событие — после ответа на SUBSCRIBE (UDA 4.2.1).
    this.later(() => this.sendEvent(sub), 50);
  }

  eventProps(service) {
    if (service === 'cds') return { SystemUpdateID: this.library.updateID, ContainerUpdateIDs: '' };
    return { SourceProtocolInfo: sourceProtocols().join(','), SinkProtocolInfo: '', CurrentConnectionIDs: '0' };
  }

  async sendEvent(sub) {
    if (!this.running || !this.subscriptions.has(sub.sid)) return;
    const body = encoder.encode(eventBody(this.eventProps(sub.service)));
    const message = [
      `NOTIFY ${sub.callback.pathname}${sub.callback.search} HTTP/1.1`,
      `HOST: ${sub.callback.host}`, `CONTENT-TYPE: ${XML_TYPE}`, 'NT: upnp:event', 'NTS: upnp:propchange',
      `SID: ${sub.sid}`, `SEQ: ${sub.seq}`, `CONTENT-LENGTH: ${body.length}`, 'CONNECTION: close', '', '',
    ].join('\r\n');
    sub.seq = sub.seq >= 0xffffffff ? 1 : sub.seq + 1;
    let socket = null;
    try {
      socket = await this.net.connect(sub.callback.hostname, Number(sub.callback.port) || 80, { protocol: 'tcp', timeout: 5 });
      this.outgoing.add(socket);
      const head8 = encoder.encode(message);
      const all = new Uint8Array(head8.length + body.length);
      all.set(head8);
      all.set(body, head8.length);
      await this.net.send(socket, all);
      // Ответ подписчика не нужен; соединение закрываем сами чуть позже.
      const s = socket;
      this.later(() => { this.outgoing.delete(s); this.net.close(s).catch(() => {}); }, 3000);
    } catch {
      if (socket) { this.outgoing.delete(socket); this.net.close(socket).catch(() => {}); }
    }
  }

  pruneSubscriptions() {
    const now = this.now();
    for (const [sid, sub] of this.subscriptions) if (sub.expires < now) this.subscriptions.delete(sid);
  }

  /** Медиатека изменилась: новый SystemUpdateID подписчикам ContentDirectory (не чаще раза в 2 с). */
  libraryChanged() {
    if (!this.running || this.eventPending) return;
    this.eventPending = true;
    this.later(() => {
      this.eventPending = false;
      this.pruneSubscriptions();
      for (const sub of this.subscriptions.values()) if (sub.service === 'cds') this.sendEvent(sub);
    }, 2000);
  }

  /** Устройства, которые обращались к серверу недавно (для «Отдаю N записей M устройствам»). */
  activeClients(windowMs = 10 * 60_000) {
    const now = this.now();
    return [...this.clients.values()].filter((c) => c.via === 'http' && now - c.lastSeen < windowMs);
  }
}
