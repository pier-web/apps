// XML UPnP: описание устройства, описания служб (SCPD), конверты SOAP и
// DIDL-Lite. Без DOM: строки собираются здесь и проверяются в
// test/media-server.test.mjs.

/** Текст и атрибуты XML: пять сущностей и вычищенные управляющие символы (XML 1.0 их не допускает). */
export function escapeXML(value) {
  return String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

/** Обратное escapeXML — для аргументов SOAP (и числовых сущностей). */
export function unescapeXML(value) {
  return String(value ?? '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, ref) => {
    const lower = ref.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    const code = lower.startsWith('#x') ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

export const DEVICE_TYPE = 'urn:schemas-upnp-org:device:MediaServer:1';
export const CDS_TYPE = 'urn:schemas-upnp-org:service:ContentDirectory:1';
export const CMS_TYPE = 'urn:schemas-upnp-org:service:ConnectionManager:1';
export const CDS_ID = 'urn:upnp-org:serviceId:ContentDirectory';
export const CMS_ID = 'urn:upnp-org:serviceId:ConnectionManager';

export const PATHS = {
  description: '/description.xml',
  cdsSCPD: '/ContentDirectory.xml',
  cmsSCPD: '/ConnectionManager.xml',
  cdsControl: '/ctl/ContentDirectory',
  cmsControl: '/ctl/ConnectionManager',
  cdsEvent: '/evt/ContentDirectory',
  cmsEvent: '/evt/ConnectionManager',
};

/**
 * Описание устройства (UPnP Device Architecture 1.0, 2.3). friendlyName — то, что
 * увидит человек в списке источников телевизора. dlna:X_DLNADOC и строки sec: —
 * для телевизоров Samsung: без них часть моделей не показывает сервер вовсе.
 */
export function deviceDescription({ uuid, name, version = '1.0', baseURL = '', icons = [] }) {
  const iconList = icons.length ? `
    <iconList>${icons.map((icon) => `
      <icon><mimetype>${escapeXML(icon.mime)}</mimetype><width>${icon.size}</width><height>${icon.size}</height><depth>24</depth><url>${escapeXML(icon.url)}</url></icon>`).join('')}
    </iconList>` : '';
  return `<?xml version="1.0" encoding="utf-8"?>
<root xmlns="urn:schemas-upnp-org:device-1-0" xmlns:dlna="urn:schemas-dlna-org:device-1-0" xmlns:sec="http://www.sec.co.kr/dlna">
  <specVersion><major>1</major><minor>0</minor></specVersion>${baseURL ? `
  <URLBase>${escapeXML(baseURL)}</URLBase>` : ''}
  <device>
    <deviceType>${DEVICE_TYPE}</deviceType>
    <friendlyName>${escapeXML(name)}</friendlyName>
    <manufacturer>Pier Store</manufacturer>
    <manufacturerURL>https://apps.bythe.net/</manufacturerURL>
    <modelDescription>Media Server for Pier</modelDescription>
    <modelName>Media Server</modelName>
    <modelNumber>${escapeXML(version)}</modelNumber>
    <modelURL>https://apps.bythe.net/media-server/</modelURL>
    <serialNumber>${escapeXML(uuid.slice(0, 8))}</serialNumber>
    <UDN>uuid:${escapeXML(uuid)}</UDN>
    <dlna:X_DLNADOC>DMS-1.50</dlna:X_DLNADOC>
    <sec:ProductCap>smi,DCM10,getMediaInfo.sec,getCaptionInfo.sec</sec:ProductCap>
    <sec:X_ProductCap>smi,DCM10,getMediaInfo.sec,getCaptionInfo.sec</sec:X_ProductCap>${iconList}
    <serviceList>
      <service>
        <serviceType>${CDS_TYPE}</serviceType>
        <serviceId>${CDS_ID}</serviceId>
        <SCPDURL>${PATHS.cdsSCPD}</SCPDURL>
        <controlURL>${PATHS.cdsControl}</controlURL>
        <eventSubURL>${PATHS.cdsEvent}</eventSubURL>
      </service>
      <service>
        <serviceType>${CMS_TYPE}</serviceType>
        <serviceId>${CMS_ID}</serviceId>
        <SCPDURL>${PATHS.cmsSCPD}</SCPDURL>
        <controlURL>${PATHS.cmsControl}</controlURL>
        <eventSubURL>${PATHS.cmsEvent}</eventSubURL>
      </service>
    </serviceList>
    <presentationURL>https://apps.bythe.net/media-server/</presentationURL>
  </device>
</root>
`;
}

// --- SCPD -------------------------------------------------------------------

function scpd(actions, variables) {
  const arg = ([name, direction, variable]) =>
    `<argument><name>${name}</name><direction>${direction}</direction><relatedStateVariable>${variable}</relatedStateVariable></argument>`;
  const action = ([name, args]) => `
    <action><name>${name}</name>${args.length ? `<argumentList>${args.map(arg).join('')}</argumentList>` : ''}</action>`;
  const variable = ([name, type, { events = false, values } = {}]) => `
    <stateVariable sendEvents="${events ? 'yes' : 'no'}"><name>${name}</name><dataType>${type}</dataType>${values ? `<allowedValueList>${values.map((v) => `<allowedValue>${v}</allowedValue>`).join('')}</allowedValueList>` : ''}</stateVariable>`;
  return `<?xml version="1.0" encoding="utf-8"?>
<scpd xmlns="urn:schemas-upnp-org:service-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <actionList>${actions.map(action).join('')}
  </actionList>
  <serviceStateTable>${variables.map(variable).join('')}
  </serviceStateTable>
</scpd>
`;
}

/** ContentDirectory:1 — Browse, Search и служебные запросы; X_GetFeatureList — для Samsung. */
export function contentDirectorySCPD() {
  return scpd([
    ['GetSearchCapabilities', [['SearchCaps', 'out', 'SearchCapabilities']]],
    ['GetSortCapabilities', [['SortCaps', 'out', 'SortCapabilities']]],
    ['GetSystemUpdateID', [['Id', 'out', 'SystemUpdateID']]],
    ['Browse', [
      ['ObjectID', 'in', 'A_ARG_TYPE_ObjectID'], ['BrowseFlag', 'in', 'A_ARG_TYPE_BrowseFlag'],
      ['Filter', 'in', 'A_ARG_TYPE_Filter'], ['StartingIndex', 'in', 'A_ARG_TYPE_Index'],
      ['RequestedCount', 'in', 'A_ARG_TYPE_Count'], ['SortCriteria', 'in', 'A_ARG_TYPE_SortCriteria'],
      ['Result', 'out', 'A_ARG_TYPE_Result'], ['NumberReturned', 'out', 'A_ARG_TYPE_Count'],
      ['TotalMatches', 'out', 'A_ARG_TYPE_Count'], ['UpdateID', 'out', 'A_ARG_TYPE_UpdateID'],
    ]],
    ['Search', [
      ['ContainerID', 'in', 'A_ARG_TYPE_ObjectID'], ['SearchCriteria', 'in', 'A_ARG_TYPE_SearchCriteria'],
      ['Filter', 'in', 'A_ARG_TYPE_Filter'], ['StartingIndex', 'in', 'A_ARG_TYPE_Index'],
      ['RequestedCount', 'in', 'A_ARG_TYPE_Count'], ['SortCriteria', 'in', 'A_ARG_TYPE_SortCriteria'],
      ['Result', 'out', 'A_ARG_TYPE_Result'], ['NumberReturned', 'out', 'A_ARG_TYPE_Count'],
      ['TotalMatches', 'out', 'A_ARG_TYPE_Count'], ['UpdateID', 'out', 'A_ARG_TYPE_UpdateID'],
    ]],
    ['X_GetFeatureList', [['FeatureList', 'out', 'A_ARG_TYPE_Featurelist']]],
  ], [
    ['SearchCapabilities', 'string'],
    ['SortCapabilities', 'string'],
    ['SystemUpdateID', 'ui4', { events: true }],
    ['A_ARG_TYPE_ObjectID', 'string'],
    ['A_ARG_TYPE_BrowseFlag', 'string', { values: ['BrowseMetadata', 'BrowseDirectChildren'] }],
    ['A_ARG_TYPE_Filter', 'string'],
    ['A_ARG_TYPE_Index', 'ui4'],
    ['A_ARG_TYPE_Count', 'ui4'],
    ['A_ARG_TYPE_SortCriteria', 'string'],
    ['A_ARG_TYPE_SearchCriteria', 'string'],
    ['A_ARG_TYPE_Result', 'string'],
    ['A_ARG_TYPE_UpdateID', 'ui4'],
    ['A_ARG_TYPE_Featurelist', 'string'],
  ]);
}

export function connectionManagerSCPD() {
  return scpd([
    ['GetProtocolInfo', [['Source', 'out', 'SourceProtocolInfo'], ['Sink', 'out', 'SinkProtocolInfo']]],
    ['GetCurrentConnectionIDs', [['ConnectionIDs', 'out', 'CurrentConnectionIDs']]],
    ['GetCurrentConnectionInfo', [
      ['ConnectionID', 'in', 'A_ARG_TYPE_ConnectionID'],
      ['RcsID', 'out', 'A_ARG_TYPE_RcsID'], ['AVTransportID', 'out', 'A_ARG_TYPE_AVTransportID'],
      ['ProtocolInfo', 'out', 'A_ARG_TYPE_ProtocolInfo'], ['PeerConnectionManager', 'out', 'A_ARG_TYPE_ConnectionManager'],
      ['PeerConnectionID', 'out', 'A_ARG_TYPE_ConnectionID'], ['Direction', 'out', 'A_ARG_TYPE_Direction'],
      ['Status', 'out', 'A_ARG_TYPE_ConnectionStatus'],
    ]],
  ], [
    ['SourceProtocolInfo', 'string', { events: true }],
    ['SinkProtocolInfo', 'string', { events: true }],
    ['CurrentConnectionIDs', 'string', { events: true }],
    ['A_ARG_TYPE_ConnectionStatus', 'string', { values: ['OK', 'ContentFormatMismatch', 'InsufficientBandwidth', 'UnreliableChannel', 'Unknown'] }],
    ['A_ARG_TYPE_ConnectionManager', 'string'],
    ['A_ARG_TYPE_Direction', 'string', { values: ['Input', 'Output'] }],
    ['A_ARG_TYPE_ProtocolInfo', 'string'],
    ['A_ARG_TYPE_ConnectionID', 'i4'],
    ['A_ARG_TYPE_AVTransportID', 'i4'],
    ['A_ARG_TYPE_RcsID', 'i4'],
  ]);
}

// --- SOAP -------------------------------------------------------------------

/** Ответ на действие: <u:BrowseResponse> с выходными аргументами по порядку. */
export function soapResponse(serviceType, action, args) {
  const body = Object.entries(args).map(([key, value]) => `<${key}>${escapeXML(value)}</${key}>`).join('');
  return `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action}Response xmlns:u="${serviceType}">${body}</u:${action}Response></s:Body></s:Envelope>
`;
}

/** Ошибка UPnP (UDA 3.2.2): 401 — нет такого действия, 402 — неверные аргументы, 701 — нет объекта. */
export function soapFault(code, description) {
  return `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><s:Fault><faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring><detail><UPnPError xmlns="urn:schemas-upnp-org:control-1-0"><errorCode>${code}</errorCode><errorDescription>${escapeXML(description)}</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>
`;
}

/**
 * Разбор запроса SOAP: действие — из заголовка SOAPACTION ("urn:…:ContentDirectory:1#Browse")
 * или, если его нет, из имени первого элемента в Body; аргументы — дочерние элементы.
 * Регулярные выражения вместо XML-парсера: в Node его нет, а запросы UPnP плоские.
 */
export function parseSOAP(body, soapActionHeader = '') {
  const header = String(soapActionHeader).trim().replace(/^"|"$/g, '');
  let serviceType = '';
  let action = '';
  if (header.includes('#')) [serviceType, action] = header.split('#');
  const text = String(body);
  const bodyMatch = /<(?:[\w-]+:)?Body\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?Body>/i.exec(text);
  const inner = bodyMatch ? bodyMatch[1] : text;
  const actionMatch = /<(?:([\w-]+):)?([\w-]+)\b([^>]*?)(\/?)>/.exec(inner);
  if (actionMatch && !action) action = actionMatch[2];
  if (actionMatch && !serviceType) {
    const ns = /xmlns(?::[\w-]+)?\s*=\s*["']([^"']+)["']/.exec(actionMatch[3]);
    if (ns) serviceType = ns[1];
  }
  const args = {};
  if (actionMatch && !actionMatch[4]) {
    const start = actionMatch.index + actionMatch[0].length;
    const close = new RegExp(`</(?:[\\w-]+:)?${actionMatch[2]}\\s*>`).exec(inner.slice(start));
    const argsText = inner.slice(start, close ? start + close.index : undefined);
    for (const m of argsText.matchAll(/<(?:[\w-]+:)?([\w-]+)\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[\w-]+:)?\1\s*>)/g)) {
      args[m[1]] = unescapeXML(m[2] ?? '');
    }
  }
  return { serviceType, action, args };
}

// --- DIDL-Lite --------------------------------------------------------------

const DIDL_OPEN = '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:dlna="urn:schemas-dlna-org:metadata-1-0/" xmlns:sec="http://www.sec.co.kr/">';

/** Дата для dc:date: ISO 8601 без миллисекунд. */
export function didlDate(ms) {
  // Раньше 1980 года — не дата съёмки, а «нет даты» у файловой системы.
  if (!Number.isFinite(ms) || ms < 315532800000) return '';
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * DIDL-Lite из готовых объектов:
 * контейнер — { container: true, id, parentID, title, childCount, upnpClass? };
 * запись — { id, parentID, title, upnpClass, date?, res: [{ url, protocolInfo, size? }], subtitle? }.
 */
export function didl(objects) {
  const parts = [DIDL_OPEN];
  for (const o of objects) {
    if (o.container) {
      parts.push(`<container id="${escapeXML(o.id)}" parentID="${escapeXML(o.parentID)}" restricted="1" searchable="1" childCount="${o.childCount | 0}">`
        + `<dc:title>${escapeXML(o.title)}</dc:title><upnp:class>${escapeXML(o.upnpClass || 'object.container.storageFolder')}</upnp:class>`
        + `${o.date ? `<dc:date>${escapeXML(o.date)}</dc:date>` : ''}</container>`);
      continue;
    }
    const res = (o.res || []).map((r) => `<res protocolInfo="${escapeXML(r.protocolInfo)}"${Number.isFinite(r.size) ? ` size="${r.size}"` : ''}>${escapeXML(r.url)}</res>`).join('');
    const caption = o.subtitle ? `<sec:CaptionInfoEx sec:type="srt">${escapeXML(o.subtitle)}</sec:CaptionInfoEx><sec:CaptionInfo sec:type="srt">${escapeXML(o.subtitle)}</sec:CaptionInfo>` : '';
    parts.push(`<item id="${escapeXML(o.id)}" parentID="${escapeXML(o.parentID)}" restricted="1">`
      + `<dc:title>${escapeXML(o.title)}</dc:title><upnp:class>${escapeXML(o.upnpClass)}</upnp:class>`
      + `${o.date ? `<dc:date>${escapeXML(o.date)}</dc:date>` : ''}${o.album ? `<upnp:album>${escapeXML(o.album)}</upnp:album>` : ''}`
      + `${res}${caption}</item>`);
  }
  parts.push('</DIDL-Lite>');
  return parts.join('');
}

/** Ответ X_GetFeatureList (Samsung): где лежат видео, музыка и фото. */
export function featureList({ video, audio, image }) {
  return `<?xml version="1.0" encoding="utf-8"?>
<Features xmlns="urn:schemas-upnp-org:av:avs" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="urn:schemas-upnp-org:av:avs http://www.upnp.org/schemas/av/avs.xsd"><Feature name="samsung.com_BASICVIEW" version="1"><container id="${escapeXML(audio)}" type="object.item.audioItem"/><container id="${escapeXML(video)}" type="object.item.videoItem"/><container id="${escapeXML(image)}" type="object.item.imageItem"/></Feature></Features>`;
}

/** Тело события GENA (UDA 4.2.1): свойства службы. */
export function eventBody(props) {
  return `<?xml version="1.0" encoding="utf-8"?>
<e:propertyset xmlns:e="urn:schemas-upnp-org:event-1-0">${Object.entries(props).map(([k, v]) => `<e:property><${k}>${escapeXML(v)}</${k}></e:property>`).join('')}</e:propertyset>
`;
}
