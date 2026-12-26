// i18n catalogs (mobile, plan task 11). Keys are ASCII dot-notation; values
// are the only localized text. English is the fallback locale (repo policy);
// no interpolation in v1. Mirrors the client precedent
// apps/client/src/i18n/catalog.ts (mobile has no language settings store yet,
// so Language is declared here; DEFAULT_LANGUAGE pins the screen locale).
//
// The ru/en key sets are kept in parity by i18n.test.ts, so every new key
// must be added to BOTH locales in the same change.
//
// torrserver.kind.* / torrserver.status.* keys are produced by
// services/torrserverListModel.ts (task 3) and rendered by TorrServerScreen;
// torrserverListModel.test.ts pins the model keys against these catalogs.

export type Language = 'ru' | 'en';

type Catalog = Record<string, string>;

export const catalogs: Record<Language, Catalog> = {
  ru: {
    'torrserver.search': 'Найти в сети',
    'torrserver.loading': 'Обновляем…',
    'torrserver.empty': 'Источники не найдены',
    'torrserver.error': 'Не удалось обновить список. Повторите позже.',
    'torrserver.warning':
      '⚠ Экземпляры найдены в чужой сети - подключайтесь, только если доверяете источнику.',
    'torrserver.manual': 'Вручную',
    'torrserver.manual.placeholder': 'http://адрес:порт',
    'torrserver.add': 'Добавить',
    'torrserver.manual.invalid': 'Некорректный адрес',
    'torrserver.select': 'Выбрать',
    'torrserver.remove': 'Удалить',
    'torrserver.row.active': 'Активный',
    'torrserver.mdns.denied':
      'Поиск в сети выключен: разрешите поиск nearby-устройств или добавьте источник вручную.',
    'torrserver.kind.local': 'Локальный',
    'torrserver.kind.lan': 'Локальная сеть',
    'torrserver.kind.cloud': 'Облако',
    'torrserver.status.ok': 'Доступен',
    'torrserver.status.auth_required': 'Нужен ключ',
    'torrserver.status.self_signed': 'Самоподписанный',
    'torrserver.status.unreachable': 'Недоступен',
    'torrserver.status.probing': 'Проверка…',
  },
  en: {
    'torrserver.search': 'Find on network',
    'torrserver.loading': 'Refreshing…',
    'torrserver.empty': 'No instances found',
    'torrserver.error': 'Could not refresh the list. Try again later.',
    'torrserver.warning':
      '⚠ Instances found on a foreign network - connect only if you trust the source.',
    'torrserver.manual': 'Manual',
    'torrserver.manual.placeholder': 'http://address:port',
    'torrserver.add': 'Add',
    'torrserver.manual.invalid': 'Invalid address',
    'torrserver.select': 'Select',
    'torrserver.remove': 'Remove',
    'torrserver.row.active': 'Active',
    'torrserver.mdns.denied':
      'Network search is off: allow nearby-device search or add a source manually.',
    'torrserver.kind.local': 'Local',
    'torrserver.kind.lan': 'Local network',
    'torrserver.kind.cloud': 'Cloud',
    'torrserver.status.ok': 'Available',
    'torrserver.status.auth_required': 'Key required',
    'torrserver.status.self_signed': 'Self-signed',
    'torrserver.status.unreachable': 'Unreachable',
    'torrserver.status.probing': 'Checking…',
  },
};