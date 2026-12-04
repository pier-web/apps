// Реестр площадок. Координатор от площадок не зависит (общий интерфейс
// адаптера, см. demoMarketplace); всё, что знает о конкретной площадке
// интерфейс — имя, метка, поля настройки, секреты, — живёт здесь. Новая
// площадка = адаптер + запись в этом списке: экраны, поставки, эмулятор и
// настройки берут площадки отсюда.

import { wildberries } from './wildberries.js';
import { ozon } from './ozon.js';
import { yandexMarket } from './yandexmarket.js';

/**
 * fields — что вводит администратор: обычные поля лежат в cfg.integrations[id],
 * секретные (secret: имя ключа) — в хранилище ОС, в конфиг не попадают.
 */
export const MARKETPLACES = [
  {
    id: 'wb', name: 'Wildberries', short: 'WB', sticker: 'WILDBERRIES',
    fields: [{ key: 'token', label: 'integrations.wbToken', secret: 'wb-token' }],
    create: ({ cfg, secret, http }) => wildberries({ token: secret('wb-token'), http, stickerType: cfg.workstation.printerConfig.protocol === 'zpl' ? 'zplv' : 'svg' }),
  },
  {
    id: 'ozon', name: 'Ozon', short: 'Ozon', sticker: 'OZON',
    fields: [{ key: 'clientId', label: 'Client-Id' }, { key: 'apiKey', label: 'Api-Key', secret: 'ozon-key' }],
    create: ({ settings, secret, http }) => ozon({ clientId: settings.clientId, apiKey: secret('ozon-key'), http }),
  },
  {
    id: 'ym', name: { ru: 'Яндекс Маркет', en: 'Yandex Market' }, short: { ru: 'ЯМ', en: 'YM' }, sticker: 'ЯНДЕКС МАРКЕТ',
    fields: [{ key: 'campaignId', label: 'integrations.ymCampaign', inputmode: 'numeric' }, { key: 'apiKey', label: 'Api-Key', secret: 'ym-key' }],
    create: ({ settings, secret, http }) => yandexMarket({ campaignId: settings.campaignId, apiKey: secret('ym-key'), http }),
  },
];

const byId = new Map(MARKETPLACES.map((m) => [m.id, m]));
export const marketplace = (id) => byId.get(id);
const local = (v, lang) => (typeof v === 'string' ? v : v?.[lang] || v?.en || '');
/** Полное имя площадки на языке интерфейса; неизвестная — её id. */
export const mpName = (id, lang) => local(byId.get(id)?.name, lang) || id;
/** Короткая метка для плашек и списков. */
export const mpShort = (id, lang) => local(byId.get(id)?.short, lang) || id;
/** Секреты всех площадок — чтобы уборка (демо, выход из места) ничего не забыла. */
export const MARKETPLACE_SECRETS = MARKETPLACES.flatMap((m) => m.fields.filter((f) => f.secret).map((f) => f.secret));
