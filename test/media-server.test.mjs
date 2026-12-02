// Тесты медиасервера (src/media-server): node --test test/media-server.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, mimeFor, protocolInfo, dlnaFeatures, extOf, titleOf, sourceProtocols, FLAGS_STREAM, FLAGS_IMAGE } from '../src/media-server/mime.js';
import { escapeXML, unescapeXML, parseSOAP, soapResponse, soapFault, didl, deviceDescription, contentDirectorySCPD, connectionManagerSCPD, featureList, didlDate } from '../src/media-server/xml.js';
import { RequestParser, parseHead, parseRange, keepAlive, responseHead, encodeResponse, HttpError } from '../src/media-server/http.js';
import { parseSSDP, matchSearch, isSearch, searchDelay, searchResponse, notify, advertisements, probeMessage, probeTarget, ipv4, pickAddress } from '../src/media-server/ssdp.js';
import { Library, hash53, fileKey, sortObjects } from '../src/media-server/library.js';
import { scanTree } from '../src/media-server/scan.js';
import { MediaServer, describeClient } from '../src/media-server/server.js';

const UUID = '4d696e69-444c-164e-9d41-b827eb1f2a3c';
const enc = new TextEncoder();
const dec = new TextDecoder();
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- MIME и DLNA

test('classify by extension, case-insensitive', () => {
  assert.deepEqual(classify('Film.MKV'), { kind: 'video', mime: 'video/x-matroska', pn: null });
  assert.equal(classify('song.mp3').pn, 'MP3');
  assert.equal(classify('IMG_0001.JPG').kind, 'image');
  assert.equal(classify('track.flac').kind, 'audio');
  assert.equal(classify('notes.txt'), null);
  assert.equal(classify('.mp4'), null, 'dotfile without a name');
  assert.equal(extOf('a.b.c.MP4'), 'mp4');
  assert.equal(titleOf('My Film (2020).mkv'), 'My Film (2020)');
});

test('Samsung gets its own MIME types for Matroska and AVI', () => {
  const samsung = 'SEC_HHP_[TV] Samsung Q80 Series/1.0 UPnP/1.0';
  assert.equal(mimeFor('a.mkv', samsung), 'video/x-mkv');
  assert.equal(mimeFor('a.avi', samsung), 'video/x-avi');
  assert.equal(mimeFor('a.mkv', 'LG WebOS TV'), 'video/x-matroska');
  assert.equal(mimeFor('a.mp4', samsung), 'video/mp4');
});

test('protocolInfo: PN only when unambiguous, OP=01 for byte seeking, flags by kind', () => {
  assert.equal(protocolInfo('a.mp3'), `http-get:*:audio/mpeg:DLNA.ORG_PN=MP3;DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=${FLAGS_STREAM}`);
  assert.equal(protocolInfo('a.mp4'), `http-get:*:video/mp4:DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=${FLAGS_STREAM}`);
  assert.match(protocolInfo('a.jpg'), new RegExp(`JPEG_LRG.*${FLAGS_IMAGE}$`));
  assert.equal(dlnaFeatures({ kind: 'image', pn: 'PNG_LRG' }), `DLNA.ORG_PN=PNG_LRG;DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=${FLAGS_IMAGE}`);
  const source = sourceProtocols();
  assert.ok(source.includes('http-get:*:text/srt:*'));
  assert.equal(new Set(source).size, source.length, 'no duplicates');
});

// ---------------------------------------------------------------- XML и SOAP

test('XML escaping and unescaping', () => {
  assert.equal(escapeXML(`Tom & Jerry <"1">'s`), 'Tom &amp; Jerry &lt;&quot;1&quot;&gt;&apos;s');
  assert.equal(escapeXML('bad\u0001char'), 'badchar');
  assert.equal(unescapeXML('a &amp; b &lt;c&gt; &#1046; &#x41;'), 'a & b <c> Ж A');
  assert.equal(unescapeXML(escapeXML('Фильм & <ещё>')), 'Фильм & <ещё>');
});

test('parse a Browse SOAP request', () => {
  const body = `<?xml version="1.0"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
<s:Body><u:Browse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1">
<ObjectID>music/all</ObjectID><BrowseFlag>BrowseDirectChildren</BrowseFlag><Filter>*</Filter>
<StartingIndex>10</StartingIndex><RequestedCount>5</RequestedCount><SortCriteria>+dc:title</SortCriteria>
</u:Browse></s:Body></s:Envelope>`;
  const r = parseSOAP(body, '"urn:schemas-upnp-org:service:ContentDirectory:1#Browse"');
  assert.equal(r.action, 'Browse');
  assert.equal(r.serviceType, 'urn:schemas-upnp-org:service:ContentDirectory:1');
  assert.deepEqual(r.args, { ObjectID: 'music/all', BrowseFlag: 'BrowseDirectChildren', Filter: '*', StartingIndex: '10', RequestedCount: '5', SortCriteria: '+dc:title' });
  // Без SOAPACTION, пустые и самозакрытые аргументы, сущности.
  const r2 = parseSOAP('<Envelope><Body><m:Search xmlns:m="urn:x"><ContainerID>0</ContainerID><SearchCriteria>dc:title contains &quot;a&amp;b&quot;</SearchCriteria><Filter/><SortCriteria></SortCriteria></m:Search></Body></Envelope>');
  assert.equal(r2.action, 'Search');
  assert.equal(r2.serviceType, 'urn:x');
  assert.equal(r2.args.SearchCriteria, 'dc:title contains "a&b"');
  assert.equal(r2.args.Filter, '');
  assert.equal(r2.args.SortCriteria, '');
  assert.deepEqual(parseSOAP('<s:Envelope><s:Body><u:GetSystemUpdateID xmlns:u="urn:y"/></s:Body></s:Envelope>').args, {});
});

test('SOAP response escapes DIDL; fault carries a UPnP error code', () => {
  const xml = soapResponse('urn:schemas-upnp-org:service:ContentDirectory:1', 'Browse', { Result: '<DIDL-Lite/>', NumberReturned: 0 });
  assert.match(xml, /<u:BrowseResponse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1"><Result>&lt;DIDL-Lite\/&gt;<\/Result><NumberReturned>0<\/NumberReturned><\/u:BrowseResponse>/);
  assert.match(soapFault(701, 'No such object'), /<errorCode>701<\/errorCode><errorDescription>No such object<\/errorDescription>/);
});

test('DIDL-Lite: containers, items, res attributes, captions', () => {
  const xml = didl([
    { container: true, id: 'video', parentID: '0', title: 'Video', childCount: 2 },
    { id: 'video$abc', parentID: 'video', title: 'Tom & Jerry', upnpClass: 'object.item.videoItem', date: didlDate(Date.UTC(2024, 0, 2, 3, 4, 5)),
      res: [{ url: 'http://10.0.0.2:8200/media/abc.mkv', protocolInfo: 'http-get:*:video/x-matroska:*', size: 1234 }], subtitle: 'http://10.0.0.2:8200/subs/abc.srt' },
  ]);
  assert.match(xml, /^<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0\/DIDL-Lite\/"/);
  assert.match(xml, /<container id="video" parentID="0" restricted="1" searchable="1" childCount="2"><dc:title>Video<\/dc:title><upnp:class>object.container.storageFolder<\/upnp:class><\/container>/);
  assert.match(xml, /<dc:title>Tom &amp; Jerry<\/dc:title>/);
  assert.match(xml, /<dc:date>2024-01-02T03:04:05Z<\/dc:date>/);
  assert.match(xml, /<res protocolInfo="http-get:\*:video\/x-matroska:\*" size="1234">http:\/\/10.0.0.2:8200\/media\/abc.mkv<\/res>/);
  assert.match(xml, /<sec:CaptionInfoEx sec:type="srt">http:\/\/10.0.0.2:8200\/subs\/abc.srt<\/sec:CaptionInfoEx>/);
});

test('device description and SCPDs are well-formed enough and name the services', () => {
  const desc = deviceDescription({ uuid: UUID, name: 'Living <Room>', baseURL: 'http://10.0.0.2:8200', icons: [{ mime: 'image/png', size: 120, url: '/icon-120.png' }] });
  assert.match(desc, /<friendlyName>Living &lt;Room&gt;<\/friendlyName>/);
  assert.match(desc, new RegExp(`<UDN>uuid:${UUID}</UDN>`));
  assert.match(desc, /<deviceType>urn:schemas-upnp-org:device:MediaServer:1<\/deviceType>/);
  assert.match(desc, /<controlURL>\/ctl\/ContentDirectory<\/controlURL>/);
  assert.match(desc, /<dlna:X_DLNADOC>DMS-1.50<\/dlna:X_DLNADOC>/);
  assert.match(desc, /<icon><mimetype>image\/png<\/mimetype><width>120<\/width>/);
  for (const xml of [desc, contentDirectorySCPD(), connectionManagerSCPD()]) {
    // Каждый открытый тег закрыт (грубая, но полезная проверка без XML-парсера).
    const stack = [];
    for (const m of xml.replace(/<\?xml[^>]*\?>/, '').matchAll(/<(\/?)([\w:-]+)[^>]*?(\/?)>/g)) {
      if (m[3]) continue;
      if (m[1]) assert.equal(stack.pop(), m[2]);
      else stack.push(m[2]);
    }
    assert.equal(stack.length, 0);
  }
  assert.match(contentDirectorySCPD(), /<name>Browse<\/name>/);
  assert.match(contentDirectorySCPD(), /<name>X_GetFeatureList<\/name>/);
  assert.match(connectionManagerSCPD(), /<name>GetCurrentConnectionInfo<\/name>/);
  assert.match(featureList({ video: 'video', audio: 'music/all', image: 'photos/all' }), /<container id="music\/all" type="object.item.audioItem"\/>/);
});

// ---------------------------------------------------------------- HTTP

test('HTTP parser: headers, pipelining, split packets, body', () => {
  const p = new RequestParser();
  assert.deepEqual(p.push(enc.encode('GET /media/x.mkv HTTP/1.1\r\nHost: 10.0.0.2:8200\r\nRange: bytes=0-')), []);
  const [a, b] = p.push(enc.encode('\r\n\r\nPOST /ctl/ContentDirectory HTTP/1.1\r\nContent-Length: 5\r\nSOAPAction: "x#Browse"\r\n\r\nhello'));
  assert.equal(a.method, 'GET');
  assert.equal(a.path, '/media/x.mkv');
  assert.equal(a.headers.host, '10.0.0.2:8200');
  assert.equal(a.headers.range, 'bytes=0-');
  assert.equal(b.method, 'POST');
  assert.equal(dec.decode(b.body), 'hello');
  assert.equal(b.headers.soapaction, '"x#Browse"');
  // Тело частями.
  const p2 = new RequestParser();
  assert.deepEqual(p2.push(enc.encode('POST / HTTP/1.1\r\nContent-Length: 4\r\n\r\nab')), []);
  assert.equal(dec.decode(p2.push(enc.encode('cd'))[0].body), 'abcd');
  // chunked
  const p3 = new RequestParser();
  const [c] = p3.push(enc.encode('POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n'));
  assert.equal(dec.decode(c.body), 'abcde');
});

test('HTTP parser: percent-decoded paths, absolute form, errors', () => {
  assert.equal(parseHead('GET /a%20b?x=1 HTTP/1.1').path, '/a b');
  assert.equal(parseHead('GET http://10.0.0.2:8200/description.xml HTTP/1.1').path, '/description.xml');
  assert.throws(() => parseHead('GARBAGE'), HttpError);
  assert.throws(() => new RequestParser().push(enc.encode('POST / HTTP/1.1\r\nContent-Length: 99999999\r\n\r\n')), (e) => e.status === 413);
  assert.throws(() => new RequestParser().push(enc.encode('GET / HTTP/1.1\r\nX: ' + 'a'.repeat(20000))), (e) => e.status === 431);
});

test('keep-alive rules', () => {
  assert.equal(keepAlive({ version: '1.1', headers: {} }), true);
  assert.equal(keepAlive({ version: '1.1', headers: { connection: 'close' } }), false);
  assert.equal(keepAlive({ version: '1.0', headers: {} }), false);
  assert.equal(keepAlive({ version: '1.0', headers: { connection: 'Keep-Alive' } }), true);
});

test('Range parsing', () => {
  assert.equal(parseRange(undefined, 100), null);
  assert.deepEqual(parseRange('bytes=0-', 100), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=10-19', 100), { start: 10, end: 19 });
  assert.deepEqual(parseRange('bytes=90-200', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-500', 100), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=100-', 100), { unsatisfiable: true });
  assert.deepEqual(parseRange('bytes=0-1,5-6', 100), { start: 0, end: 1 });
  assert.equal(parseRange('items=0-1', 100), null);
  assert.equal(parseRange('bytes=20-10', 100), null);
  // Файлы больше 4 ГБ — обычные числа.
  assert.deepEqual(parseRange('bytes=5000000000-', 6000000000), { start: 5000000000, end: 5999999999 });
});

test('response head and Content-Length in bytes', () => {
  assert.equal(responseHead(206, [['Content-Range', 'bytes 0-1/2']]), 'HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-1/2\r\n\r\n');
  const bytes = encodeResponse(200, [['Content-Type', 'text/plain']], 'Ж');
  assert.match(dec.decode(bytes), /Content-Length: 2\r\n\r\nЖ$/);
  assert.equal(responseHead(200, [['X', 'a\r\nInjected: 1']]), 'HTTP/1.1 200 OK\r\nX: a Injected: 1\r\n\r\n');
});

// ---------------------------------------------------------------- SSDP

const MSEARCH = (st, mx = 2) => `M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: ${mx}\r\nST: ${st}\r\nUSER-AGENT: Tizen/6.0 UPnP/1.0 Samsung\r\n\r\n`;

test('SSDP parse and search matching', () => {
  const m = parseSSDP(MSEARCH('ssdp:all'));
  assert.equal(m.method, 'M-SEARCH');
  assert.ok(isSearch(m));
  assert.equal(m.headers.mx, '2');
  assert.equal(matchSearch('ssdp:all', UUID).length, 5);
  assert.deepEqual(matchSearch('upnp:rootdevice', UUID), [{ nt: 'upnp:rootdevice', usn: `uuid:${UUID}::upnp:rootdevice` }]);
  assert.deepEqual(matchSearch(`uuid:${UUID}`, UUID), [{ nt: `uuid:${UUID}`, usn: `uuid:${UUID}` }]);
  assert.equal(matchSearch('urn:schemas-upnp-org:device:MediaServer:1', UUID)[0].usn, `uuid:${UUID}::urn:schemas-upnp-org:device:MediaServer:1`);
  assert.equal(matchSearch('urn:schemas-upnp-org:service:ContentDirectory:1', UUID).length, 1);
  assert.equal(matchSearch('urn:schemas-upnp-org:service:ConnectionManager:1', UUID).length, 1);
  assert.equal(matchSearch('urn:schemas-upnp-org:device:MediaServer:2', UUID).length, 0, 'newer version than ours');
  assert.equal(matchSearch('urn:schemas-upnp-org:device:MediaRenderer:1', UUID).length, 0);
  assert.equal(matchSearch('uuid:other', UUID).length, 0);
  assert.equal(parseSSDP('HTTP/1.1 200 OK\r\nST: x\r\n\r\n').status, 200);
  assert.equal(parseSSDP('nonsense'), null);
  assert.equal(isSearch(parseSSDP('M-SEARCH * HTTP/1.1\r\nST: ssdp:all\r\n\r\n')), false, 'no MAN');
});

test('SSDP MX delay is jittered and capped', () => {
  assert.equal(searchDelay('3', () => 0), 0);
  assert.equal(searchDelay('3', () => 0.5), 1500);
  assert.equal(searchDelay('120', () => 0.999), 4995);
  assert.equal(searchDelay('', () => 0.5), 500);
});

test('SSDP NOTIFY and search response', () => {
  const [root] = advertisements(UUID);
  const alive = notify({ ...root, location: 'http://10.0.0.2:8200/description.xml', server: 'macOS/1.0 UPnP/1.0 X/1' });
  assert.match(alive, /^NOTIFY \* HTTP\/1\.1\r\nHOST: 239\.255\.255\.250:1900\r\nNT: upnp:rootdevice\r\nNTS: ssdp:alive\r\n/);
  assert.match(alive, /CACHE-CONTROL: max-age=1800\r\n/);
  assert.match(alive, /LOCATION: http:\/\/10\.0\.0\.2:8200\/description\.xml\r\n/);
  assert.ok(alive.endsWith('\r\n\r\n'));
  const bye = notify({ ...root, alive: false });
  assert.match(bye, /NTS: ssdp:byebye/);
  assert.doesNotMatch(bye, /LOCATION/);
  const resp = searchResponse({ st: 'upnp:rootdevice', usn: 'u', location: 'L', server: 'S', date: 'D' });
  assert.match(resp, /^HTTP\/1\.1 200 OK\r\n/);
  assert.match(resp, /\r\nEXT:\r\n/);
  assert.match(resp, /\r\nST: upnp:rootdevice\r\nUSN: u\r\n/);
  assert.equal(parseSSDP(probeMessage('n1')).headers.st, probeTarget('n1'));
});

test('own address: IPv4 normalization and choice by subnet', () => {
  assert.equal(ipv4('::ffff:192.168.1.5'), '192.168.1.5');
  assert.equal(ipv4('fe80::1'), null);
  assert.equal(ipv4('300.1.1.1'), null);
  const mine = ['192.168.1.20', '10.8.0.3', '127.0.0.1'];
  assert.equal(pickAddress(mine, '192.168.1.77'), '192.168.1.20');
  assert.equal(pickAddress(mine, '10.8.0.9'), '10.8.0.3');
  assert.equal(pickAddress(mine, '127.0.0.1'), '127.0.0.1');
  assert.equal(pickAddress(mine, null), '192.168.1.20');
  assert.equal(pickAddress([], '1.2.3.4'), null);
});

// ---------------------------------------------------------------- Медиатека

const ROOT = { key: '/Users/me/Media', name: 'Media', handle: { id: 'h1', path: '/Users/me/Media', name: 'Media', kind: 'directory' } };
const FILES = [
  { rel: 'Movies/Film 10.mkv', size: 1000, modified: 1700000000000 },
  { rel: 'Movies/Film 2.mp4', size: 2000, modified: 1700000001000 },
  { rel: 'Movies/Film 2.srt', size: 10, modified: 1700000001000 },
  { rel: 'Music/Album A/01 Intro.mp3', size: 300, modified: 1 },
  { rel: 'Music/Album A/02 Song.flac', size: 400, modified: 2 },
  { rel: 'Photos/2024/beach.jpg', size: 50, modified: 3 },
  { rel: 'Empty/readme.txt', size: 5, modified: 4 },
  { rel: 'clip.mov', size: 70, modified: 5 },
];

function library() {
  const lib = new Library();
  lib.setRoot(ROOT, FILES);
  return lib;
}

test('library: stable IDs from path, stats, root containers', () => {
  const lib = library();
  assert.equal(hash53('abc'), hash53('abc'));
  assert.notEqual(fileKey('/a', 'x.mp4'), fileKey('/b', 'x.mp4'));
  assert.deepEqual(lib.stats(), { video: 3, audio: 2, image: 1, items: 6, size: 1000 + 2000 + 300 + 400 + 50 + 70, folders: 1 });
  const again = library();
  assert.deepEqual([...again.items.keys()].sort(), [...lib.items.keys()].sort(), 'same IDs after a rescan');
  const root = lib.browse('0', 'BrowseDirectChildren');
  assert.deepEqual(root.objects.map((o) => o.id), ['video', 'music', 'photos', 'folders']);
  assert.equal(lib.browse('0', 'BrowseMetadata').objects[0].parentID, '-1');
});

test('library: by-type views, natural sort, paging', () => {
  const lib = library();
  const video = lib.browse('video', 'BrowseDirectChildren');
  assert.deepEqual(video.objects.map((o) => o.title), ['clip', 'Film 2', 'Film 10']);
  assert.ok(video.objects.every((o) => o.id.startsWith('video$') && o.parentID === 'video'));
  const page = lib.browse('video', 'BrowseDirectChildren', 1, 1);
  assert.equal(page.total, 3);
  assert.deepEqual(page.objects.map((o) => o.title), ['Film 2']);
  assert.equal(lib.browse('video', 'BrowseDirectChildren', 5, 10).objects.length, 0);
  const music = lib.browse('music', 'BrowseDirectChildren').objects;
  assert.deepEqual(music.map((o) => o.title), ['All Tracks', 'Album A']);
  assert.equal(music[1].upnpClass, 'object.container.album.musicAlbum');
  const tracks = lib.browse(music[1].id, 'BrowseDirectChildren').objects;
  assert.deepEqual(tracks.map((o) => o.title), ['01 Intro', '02 Song']);
  // BrowseMetadata на запись в виде по типу — тот же родитель.
  const meta = lib.browse(tracks[0].id, 'BrowseMetadata').objects[0];
  assert.equal(meta.parentID, music[1].id);
  assert.equal(lib.browse('nope', 'BrowseDirectChildren'), null);
  assert.equal(lib.browse('video$zzz', 'BrowseMetadata'), null);
  // Сортировка по запросу клиента: по убыванию названия.
  assert.deepEqual(sortObjects(video.objects, '-dc:title').map((o) => o.title), ['Film 10', 'Film 2', 'clip']);
});

test('library: folder view hides folders without media and links subtitles', () => {
  const lib = library();
  const [rootDir] = lib.browse('folders', 'BrowseDirectChildren').objects;
  assert.equal(rootDir.title, 'Media');
  const top = lib.browse(rootDir.id, 'BrowseDirectChildren').objects;
  assert.deepEqual(top.map((o) => o.title), ['Movies', 'Music', 'Photos', 'clip'], 'Empty/ is hidden, folders first');
  const movies = lib.browse(top[0].id, 'BrowseDirectChildren').objects;
  const film2 = movies.find((o) => o.title === 'Film 2');
  assert.ok(film2.id.startsWith('i'));
  assert.equal(film2.item.subtitle, 'Movies/Film 2.srt');
  assert.equal(movies.find((o) => o.title === 'Film 10').item.subtitle, null);
});

test('library: search by class and title', () => {
  const lib = library();
  const videos = lib.search('0', 'upnp:class derivedfrom "object.item.videoItem"');
  assert.equal(videos.total, 3);
  const audio = lib.search('0', '(upnp:class derivedfrom "object.item.audioItem") and dc:title contains "song"');
  assert.deepEqual(audio.objects.map((o) => o.title), ['02 Song']);
  assert.equal(lib.search('0', '*').total, 6);
  assert.equal(lib.search('0', 'upnp:class = "object.container.album.musicAlbum"').total, 0);
});

test('library: subtree replacement changes SystemUpdateID only on real change', () => {
  const lib = library();
  const before = lib.updateID;
  assert.equal(lib.replaceSubtree(ROOT.key, 'Movies', FILES.filter((f) => f.rel.startsWith('Movies/'))), false);
  assert.equal(lib.updateID, before);
  assert.equal(lib.replaceSubtree(ROOT.key, 'Movies', [{ rel: 'Movies/New.mkv', size: 5, modified: 9 }]), true);
  assert.equal(lib.updateID, before + 1);
  assert.deepEqual(lib.browse('video', 'BrowseDirectChildren').objects.map((o) => o.title), ['clip', 'New']);
  lib.removeRoot(ROOT.key);
  assert.equal(lib.stats().items, 0);
});

// ---------------------------------------------------------------- Сканер

function fakeFS(tree, pageSize = 2) {
  // tree: { 'a/b': [entries] } — содержимое папок по относительному пути.
  return {
    calls: 0,
    async list(handle, rel, { offset = 0, limit = 10000 } = {}) {
      this.calls += 1;
      const all = tree[rel] || [];
      const n = Math.min(limit, pageSize);
      const page = all.slice(offset, offset + n);
      if (offset + n < all.length) page.next = offset + n;
      return page;
    },
  };
}

test('scanner: recursive, paginated, skips hidden, system folders and non-media', async () => {
  const fs = fakeFS({
    '': [{ name: '.DS_Store', kind: 'file' }, { name: 'Movies', kind: 'directory' }, { name: 'Photos Library.photoslibrary', kind: 'directory' }, { name: 'a.mp4', kind: 'file', size: 1, modified: 1 }, { name: 'notes.txt', kind: 'file' }],
    Movies: [{ name: 'x.mkv', kind: 'file', size: 2, modified: 2 }, { name: 'x.srt', kind: 'file', size: 3, modified: 3 }, { name: '@eaDir', kind: 'directory' }],
  });
  const r = await scanTree(fs, { id: 'h' });
  assert.deepEqual(r.files.map((f) => f.rel).sort(), ['Movies/x.mkv', 'Movies/x.srt', 'a.mp4']);
  assert.deepEqual(r.dirs, ['', 'Movies']);
  assert.ok(fs.calls >= 4, 'paged');
});

// ---------------------------------------------------------------- Сервер целиком

/** Поддельный epwa.net: слушатели, сокеты и файлы в памяти, петля рассылки, как у Pier. */
function fakePier({ files = {}, self = '192.168.1.20' } = {}) {
  const handlers = {};
  const on = (event, fn) => { (handlers[event] ||= []).push(fn); };
  const fire = (event, payload) => (handlers[event] || []).forEach((fn) => fn(payload));
  const out = new Map(); // сокет → байты, которые сервер в него написал
  const datagrams = [];
  const listeners = [];
  const closed = new Set();
  let n = 0;
  const append = (socket, bytes) => {
    const prev = out.get(socket) || new Uint8Array(0);
    const next = new Uint8Array(prev.length + bytes.length);
    next.set(prev);
    next.set(bytes, prev.length);
    out.set(socket, next);
  };
  const net = {
    async listen(o) {
      const listener = `L${++n}`;
      listeners.push({ listener, ...o });
      return { listener, port: o.port || 49152 };
    },
    async sendTo(listener, host, port, data) {
      datagrams.push({ listener, host, port, data: String(data) });
      // Петля рассылки: своё сообщение в группу возвращается с адресом интерфейса.
      if (host === '239.255.255.250') queueMicrotask(() => fire('net-datagram', { listener, data: enc.encode(String(data)), remote: { host: self, port: 1900 } }));
      return String(data).length;
    },
    async send(socket, data) {
      if (closed.has(socket)) throw Object.assign(new Error('closed'), { code: 'E_UNAVAILABLE' });
      append(socket, typeof data === 'string' ? enc.encode(data) : data);
      return data.length;
    },
    async sendFile(socket, { handle, path, offset = 0, length }) {
      const bytes = files[`${handle.id}:${path}`];
      if (!bytes) throw Object.assign(new Error('no file'), { code: 'E_UNAVAILABLE' });
      if (offset > bytes.length) throw Object.assign(new Error('offset'), { code: 'E_BAD_PARAMS' });
      const slice = bytes.subarray(offset, length === undefined ? undefined : offset + length);
      append(socket, slice);
      return slice.length;
    },
    async close(socket) { if (!closed.has(socket)) { closed.add(socket); queueMicrotask(() => fire('socket-close', { socket })); } },
    async stopListen() {},
    async connect() { return `C${++n}`; },
  };
  return { net, on, fire, out, datagrams, listeners, closed };
}

/** Ответ HTTP из байтов сокета: статус, заголовки, тело. */
function parseResponse(bytes) {
  const text = Buffer.from(bytes).toString('latin1');
  const end = text.indexOf('\r\n\r\n');
  const [status, ...lines] = text.slice(0, end).split('\r\n');
  const headers = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
  return { status: Number(status.split(' ')[1]), headers, body: bytes.subarray(end + 4) };
}

async function startServer(extra = {}) {
  const lib = library();
  const film = new Uint8Array(1000).map((_, i) => i % 251);
  const pier = fakePier({ files: { 'h1:Movies/Film 10.mkv': film, 'h1:Movies/Film 2.srt': enc.encode('1\nHi there') } });
  const events = [];
  const server = new MediaServer({
    net: pier.net, on: pier.on, library: lib, config: () => ({ uuid: UUID, name: 'Test Server', port: 8200 }),
    emit: (e) => events.push(e), random: () => 0, probeWait: 5, os: 'macOS', ...extra,
  });
  await server.start();
  return { server, pier, lib, film, events };
}

async function request(pier, socket, text, wait = 15) {
  pier.out.delete(socket);
  pier.fire('socket-data', { socket, data: enc.encode(text) });
  await tick(wait);
  return parseResponse(pier.out.get(socket));
}

test('server: start listens on SSDP group and LAN TCP, learns its address, announces', async () => {
  const { server, pier } = await startServer();
  assert.deepEqual(pier.listeners.map((l) => [l.protocol, l.interface, l.port, l.multicast]), [['udp', 'lan', 1900, '239.255.255.250'], ['tcp', 'lan', 8200, undefined]]);
  assert.deepEqual(server.addressList(), ['192.168.1.20']);
  const notifies = pier.datagrams.filter((d) => d.data.startsWith('NOTIFY'));
  assert.equal(notifies.length, 5);
  assert.ok(notifies.every((d) => d.host === '239.255.255.250' && /LOCATION: http:\/\/192\.168\.1\.20:8200\/description\.xml/.test(d.data)));
  await server.stop();
  const byes = pier.datagrams.filter((d) => /NTS: ssdp:byebye/.test(d.data));
  assert.equal(byes.length, 5);
});

test('server: M-SEARCH from a TV → unicast responses; then description, Browse and a ranged GET', async () => {
  const { server, pier, lib, film, events } = await startServer();
  const [ssdp, http] = pier.listeners.map((l) => l.listener);
  pier.datagrams.length = 0;

  // 1. Телевизор ищет медиасерверы.
  pier.fire('net-datagram', { listener: ssdp, data: enc.encode(MSEARCH('urn:schemas-upnp-org:device:MediaServer:1')), remote: { host: '192.168.1.50', port: 50123 } });
  await tick();
  const replies = pier.datagrams.filter((d) => d.host === '192.168.1.50');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].port, 50123);
  const reply = parseSSDP(replies[0].data);
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.st, 'urn:schemas-upnp-org:device:MediaServer:1');
  assert.equal(reply.headers.location, 'http://192.168.1.20:8200/description.xml');
  assert.equal(reply.headers.usn, `uuid:${UUID}::urn:schemas-upnp-org:device:MediaServer:1`);
  // ssdp:all — пять ответов, чужой тип — ни одного.
  pier.fire('net-datagram', { listener: ssdp, data: enc.encode(MSEARCH('ssdp:all')), remote: { host: '192.168.1.51', port: 1901 } });
  pier.fire('net-datagram', { listener: ssdp, data: enc.encode(MSEARCH('urn:schemas-upnp-org:device:MediaRenderer:1')), remote: { host: '192.168.1.52', port: 1902 } });
  await tick();
  assert.equal(pier.datagrams.filter((d) => d.host === '192.168.1.51').length, 5);
  assert.equal(pier.datagrams.filter((d) => d.host === '192.168.1.52').length, 0);

  // 2. Описание устройства.
  pier.fire('net-connection', { listener: http, socket: 's1', remote: { host: '192.168.1.50', port: 40000 } });
  const ua = 'SEC_HHP_[TV] Samsung/1.0 UPnP/1.0';
  const desc = await request(pier, 's1', `GET /description.xml HTTP/1.1\r\nHost: 192.168.1.20:8200\r\nUser-Agent: ${ua}\r\n\r\n`);
  assert.equal(desc.status, 200);
  assert.match(desc.headers['content-type'], /text\/xml/);
  assert.equal(Number(desc.headers['content-length']), desc.body.length);
  assert.match(dec.decode(desc.body), /<friendlyName>Test Server<\/friendlyName>/);
  assert.match(desc.headers.server, /^macOS\/1\.0 UPnP\/1\.0 DLNADOC\/1\.50/);

  // 3. Browse корня и видео — на том же keep-alive соединении.
  const browse = (id, flag = 'BrowseDirectChildren', start = 0, count = 0) => {
    const body = `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:Browse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1"><ObjectID>${id}</ObjectID><BrowseFlag>${flag}</BrowseFlag><Filter>*</Filter><StartingIndex>${start}</StartingIndex><RequestedCount>${count}</RequestedCount><SortCriteria></SortCriteria></u:Browse></s:Body></s:Envelope>`;
    return request(pier, 's1', `POST /ctl/ContentDirectory HTTP/1.1\r\nHost: 192.168.1.20:8200\r\nUser-Agent: ${ua}\r\nContent-Type: text/xml; charset="utf-8"\r\nSOAPACTION: "urn:schemas-upnp-org:service:ContentDirectory:1#Browse"\r\nContent-Length: ${enc.encode(body).length}\r\n\r\n${body}`);
  };
  const rootResp = await browse('0');
  assert.equal(rootResp.status, 200);
  const rootXML = unescapeXML(dec.decode(rootResp.body));
  assert.match(rootXML, /<NumberReturned>4<\/NumberReturned>|NumberReturned>4</);
  assert.match(rootXML, /<container id="video" parentID="0"/);
  const videoResp = unescapeXML(dec.decode((await browse('video', 'BrowseDirectChildren', 0, 2)).body));
  assert.match(videoResp, /<TotalMatches>3<\/TotalMatches>/);
  assert.match(videoResp, /<NumberReturned>2<\/NumberReturned>/);
  const key = [...lib.items.values()].find((i) => i.name === 'Film 10.mkv').key;
  const allVideo = unescapeXML(dec.decode((await browse('video')).body));
  assert.match(allVideo, new RegExp(`<res protocolInfo="http-get:\\*:video/x-mkv:DLNA.ORG_OP=01;[^"]*" size="1000">http://192.168.1.20:8200/media/${key}.mkv</res>`), 'Samsung MIME in DIDL');
  const missing = await browse('nope');
  assert.equal(missing.status, 500);
  assert.match(dec.decode(missing.body), /<errorCode>701<\/errorCode>/);

  // 4. GET с Range: 206 и ровно те байты.
  const ranged = await request(pier, 's1', `GET /media/${key}.mkv HTTP/1.1\r\nHost: 192.168.1.20:8200\r\nRange: bytes=100-199\r\ngetcontentFeatures.dlna.org: 1\r\nUser-Agent: ${ua}\r\n\r\n`);
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers['content-range'], 'bytes 100-199/1000');
  assert.equal(ranged.headers['content-length'], '100');
  assert.equal(ranged.headers['accept-ranges'], 'bytes');
  assert.equal(ranged.headers['content-type'], 'video/x-mkv');
  assert.equal(ranged.headers['transfermode.dlna.org'], 'Streaming');
  assert.match(ranged.headers['contentfeatures.dlna.org'], /DLNA\.ORG_OP=01/);
  assert.deepEqual([...ranged.body], [...film.subarray(100, 200)]);
  assert.ok(!pier.closed.has('s1'), 'keep-alive');

  // Без Range — 200 и весь файл; HEAD — только заголовки; за концом — 416.
  const whole = await request(pier, 's1', `GET /media/${key}.mkv HTTP/1.1\r\nHost: 192.168.1.20:8200\r\n\r\n`);
  assert.equal(whole.status, 200);
  assert.equal(whole.body.length, 1000);
  const head = await request(pier, 's1', `HEAD /media/${key}.mkv HTTP/1.1\r\nHost: 192.168.1.20:8200\r\n\r\n`);
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], '1000');
  assert.equal(head.body.length, 0);
  const beyond = await request(pier, 's1', `GET /media/${key}.mkv HTTP/1.1\r\nHost: 192.168.1.20:8200\r\nRange: bytes=5000-\r\n\r\n`);
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers['content-range'], 'bytes */1000');
  const notFound = await request(pier, 's1', 'GET /media/zzz.mkv HTTP/1.1\r\nHost: x\r\n\r\n');
  assert.equal(notFound.status, 404);

  // Устройство узнано и записано, передача отмечена в журнале.
  const tv = server.clients.get('192.168.1.50');
  assert.equal(tv.name, 'Samsung TV');
  assert.ok(tv.bytes >= 1100);
  assert.ok(events.some((e) => e.type === 'client-new' && e.client.host === '192.168.1.50'));
  assert.ok(events.some((e) => e.type === 'stream-end' && e.stream.sent === 100));
  assert.equal(server.streams.size, 0);
  await server.stop();
});

test('server: two clients at once, pipelined requests answered in order, Connection: close', async () => {
  const { server, pier, lib, film } = await startServer();
  const http = pier.listeners[1].listener;
  const key = [...lib.items.values()].find((i) => i.name === 'Film 10.mkv').key;
  pier.fire('net-connection', { listener: http, socket: 'a', remote: { host: '192.168.1.60', port: 1 } });
  pier.fire('net-connection', { listener: http, socket: 'b', remote: { host: '192.168.1.61', port: 2 } });
  pier.fire('socket-data', { socket: 'a', data: enc.encode(`GET /media/${key}.mkv HTTP/1.1\r\nRange: bytes=0-9\r\n\r\nGET /media/${key}.mkv HTTP/1.1\r\nRange: bytes=10-19\r\nConnection: close\r\n\r\n`) });
  pier.fire('socket-data', { socket: 'b', data: enc.encode(`GET /media/${key}.mkv HTTP/1.0\r\nRange: bytes=990-\r\n\r\n`) });
  await tick(20);
  const a = pier.out.get('a');
  const first = parseResponse(a);
  assert.equal(first.status, 206);
  assert.deepEqual([...first.body.subarray(0, 10)], [...film.subarray(0, 10)]);
  const second = parseResponse(first.body.subarray(10));
  assert.equal(second.headers['content-range'], 'bytes 10-19/1000');
  assert.deepEqual([...second.body], [...film.subarray(10, 20)]);
  assert.ok(pier.closed.has('a'), 'closed after Connection: close');
  const b = parseResponse(pier.out.get('b'));
  assert.deepEqual([...b.body], [...film.subarray(990)]);
  assert.ok(pier.closed.has('b'), 'HTTP/1.0 without keep-alive closes');
  assert.equal(server.clients.size, 2);
  await server.stop();
});

test('server: subtitles, ConnectionManager, GENA subscribe, blocked devices', async () => {
  const blocked = new Set(['192.168.1.99']);
  const { server, pier, lib } = await startServer({ isBlocked: (h) => blocked.has(h) });
  const [ssdp, http] = pier.listeners.map((l) => l.listener);
  const film2 = [...lib.items.values()].find((i) => i.name === 'Film 2.mp4');
  pier.fire('net-connection', { listener: http, socket: 'c', remote: { host: '192.168.1.70', port: 3 } });
  const subs = await request(pier, 'c', `GET /subs/${film2.key}.srt HTTP/1.1\r\nHost: 192.168.1.20:8200\r\n\r\n`);
  assert.equal(subs.status, 200);
  assert.match(dec.decode(subs.body), /Hi/);
  const video = await request(pier, 'c', `HEAD /media/${film2.key}.mp4 HTTP/1.1\r\nHost: 192.168.1.20:8200\r\n\r\n`);
  assert.equal(video.headers['captioninfo.sec'], `http://192.168.1.20:8200/subs/${film2.key}.srt`);

  const cm = '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:GetProtocolInfo xmlns:u="urn:schemas-upnp-org:service:ConnectionManager:1"/></s:Body></s:Envelope>';
  const proto = await request(pier, 'c', `POST /ctl/ConnectionManager HTTP/1.1\r\nSOAPACTION: "urn:schemas-upnp-org:service:ConnectionManager:1#GetProtocolInfo"\r\nContent-Length: ${cm.length}\r\n\r\n${cm}`);
  assert.match(dec.decode(proto.body), /<Source>http-get:\*:video\/mp4:/);
  const ids = '<s:Envelope><s:Body><u:GetCurrentConnectionIDs xmlns:u="urn:schemas-upnp-org:service:ConnectionManager:1"/></s:Body></s:Envelope>';
  assert.match(dec.decode((await request(pier, 'c', `POST /ctl/ConnectionManager HTTP/1.1\r\nContent-Length: ${ids.length}\r\n\r\n${ids}`)).body), /<ConnectionIDs>0<\/ConnectionIDs>/);
  const bad = '<s:Envelope><s:Body><u:Nope xmlns:u="urn:schemas-upnp-org:service:ConnectionManager:1"/></s:Body></s:Envelope>';
  assert.match(dec.decode((await request(pier, 'c', `POST /ctl/ConnectionManager HTTP/1.1\r\nContent-Length: ${bad.length}\r\n\r\n${bad}`)).body), /<errorCode>401<\/errorCode>/);

  // GENA: подписка только с обратным адресом самого подписчика.
  const sub = await request(pier, 'c', 'SUBSCRIBE /evt/ContentDirectory HTTP/1.1\r\nCALLBACK: <http://192.168.1.70:7900/events>\r\nNT: upnp:event\r\nTIMEOUT: Second-300\r\n\r\n');
  assert.equal(sub.status, 200);
  assert.match(sub.headers.sid, /^uuid:/);
  assert.equal(sub.headers.timeout, 'Second-300');
  await tick(80);
  const event = [...pier.out.entries()].find(([s]) => s.startsWith('C'));
  assert.ok(event, 'initial event sent');
  assert.match(dec.decode(event[1]), /^NOTIFY \/events HTTP\/1\.1\r\n[\s\S]*SEQ: 0[\s\S]*<SystemUpdateID>\d+<\/SystemUpdateID>/);
  const foreign = await request(pier, 'c', 'SUBSCRIBE /evt/ContentDirectory HTTP/1.1\r\nCALLBACK: <http://10.0.0.1/x>\r\nNT: upnp:event\r\n\r\n');
  assert.equal(foreign.status, 412);
  const unsub = await request(pier, 'c', `UNSUBSCRIBE /evt/ContentDirectory HTTP/1.1\r\nSID: ${sub.headers.sid}\r\n\r\n`);
  assert.equal(unsub.status, 200);

  // Заблокированное устройство: ни ответа на поиск, ни соединения.
  pier.datagrams.length = 0;
  pier.fire('net-datagram', { listener: ssdp, data: enc.encode(MSEARCH('ssdp:all')), remote: { host: '192.168.1.99', port: 5 } });
  pier.fire('net-connection', { listener: http, socket: 'x', remote: { host: '192.168.1.99', port: 6 } });
  await tick();
  assert.equal(pier.datagrams.filter((d) => d.host === '192.168.1.99').length, 0);
  assert.ok(pier.closed.has('x'));
  await server.stop();
});

test('server: falls back to a free port when the chosen one is taken', async () => {
  const pier = fakePier();
  const listen = pier.net.listen;
  pier.net.listen = async (o) => {
    if (o.protocol === 'tcp' && o.port === 8200) throw Object.assign(new Error('Address already in use'), { code: 'E_UNAVAILABLE' });
    return listen(o);
  };
  const events = [];
  const server = new MediaServer({ net: pier.net, on: pier.on, library: library(), config: () => ({ uuid: UUID, name: 'S', port: 8200 }), emit: (e) => events.push(e), probeWait: 5, random: () => 0 });
  await server.start();
  assert.equal(server.port, 49152);
  assert.ok(events.some((e) => e.type === 'port-busy'));
  await server.stop();
});

test('describeClient recognizes common players', () => {
  assert.equal(describeClient('Linux/4.4 UPnP/1.0 LGE WebOS TV'), 'LG TV');
  assert.equal(describeClient('VLC/3.0.20 LibVLC/3.0.20'), 'VLC');
  assert.equal(describeClient('Kodi/20.2'), 'Kodi');
  assert.equal(describeClient('Xbox/2.0.18363.0 UPnP/1.0 Xbox/2.0.18363.0'), 'Xbox');
  assert.equal(describeClient('whatever'), '');
});
