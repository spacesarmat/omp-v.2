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
    // Backend-auth section «Сервер OMP» (task 12): baseUrl config + email
    // login (ADR-005). Error keys map AuthError codes / service Errors.
    'omp.backend.title': 'Сервер OMP',
    'omp.backend.not_authed': 'Не аутентифицирован',
    'omp.backend.authed': 'Вход выполнен',
    'omp.backend.logout': 'Выйти',
    'omp.backend.url.placeholder': 'http://адрес:порт',
    'omp.backend.save': 'Сохранить',
    'omp.backend.email.placeholder': 'email',
    'omp.backend.send_code': 'Выслать код',
    'omp.backend.code.placeholder': 'Код из письма',
    'omp.backend.verify': 'Войти',
    'omp.backend.error.invalid_url': 'Некорректный адрес сервера',
    'omp.backend.error.no_url': 'Сначала сохраните адрес сервера',
    'omp.backend.error.invalid_email': 'Некорректный email',
    'omp.backend.error.invalid_code': 'Неверный код',
    'omp.backend.error.code_expired': 'Код истёк - запросите новый',
    'omp.backend.error.rate_limited': 'Слишком много запросов - подождите',
    'omp.backend.error.network': 'Сеть недоступна',
    'omp.backend.error.bad_response': 'Некорректный ответ сервера',
    'omp.backend.error.http': 'Ошибка сервера',
    'omp.backend.error.unknown': 'Не удалось выполнить вход',
    'omp.backend.sync.device_conflict':
      'Синхронизация не идёт: устройство уже привязано к другому аккаунту',
    // Task 13: AuthModal credential flow (ADR-018: explicit submit only) and
    // the self_signed fingerprint confirmation («Доверять» is the only
    // trust-writing action).
    'auth.title': 'Требуется авторизация',
    'auth.login.placeholder': 'логин',
    'auth.password.placeholder': 'пароль',
    'auth.error': 'Не удалось подключиться. Проверьте логин и пароль.',
    'auth.pending': 'Подключение…',
    'auth.submit': 'Подключить',
    'auth.cancel': 'Отмена',
    'torrserver.trust.title': 'Самоподписанный сертификат',
    'torrserver.trust.fingerprint': 'Отпечаток сертификата',
    'torrserver.trust.pending': 'Подключение…',
    'torrserver.trust.confirm': 'Доверять',
    'torrserver.trust.error':
      'Не удалось подключиться с доверенным сертификатом.',
    'torrserver.trust.cancel': 'Отмена',
    // Task 14: WiFi binding section («Привязать к текущей сети» for the
    // active source; SSID -> source list with unbind; hint when the SSID is
    // unavailable - permission denied / iOS / no native module).
    'torrserver.bind.title': 'Привязка к сети',
    'torrserver.bind.action': 'Привязать к текущей сети',
    'torrserver.bind.empty': 'Привязок нет',
    'torrserver.bind.unbind': 'Отвязать',
    'torrserver.bind.ssid_unavailable':
      'SSID недоступен: разрешите nearby-устройства или подключитесь к Wi-Fi - привязки выключены.',
    // Task 15: the special «Локальный движок» source entry (spec §5):
    // EngineManager health statuses + the ADR-018 §12 resource warning.
    'torrserver.local.title': 'Локальный движок',
    'torrserver.local.subtitle': 'Встроенный движок OMP (rust-local)',
    'torrserver.local.enable': 'Включить',
    'torrserver.local.disable': 'Выключить',
    'torrserver.local.pending': 'Подождите…',
    'torrserver.local.error': 'Не удалось переключить движок',
    'torrserver.local.status.healthy': 'Работает',
    'torrserver.local.status.degraded': 'Запускается…',
    'torrserver.local.status.unavailable': 'Выключен',
    'torrserver.local.resource':
      '⚠ Локальный движок нагружает CPU, RAM и батарею - следите за трафиком раздач.',
    // Task 16: explicit probe-failure state for the self_signed flow (a null
    // fingerprint never navigates Home silently), the TorrServe APK handoff
    // (spec §5: official releases page, no hardcoded version) and the
    // manual-add hint while discovery is not injected yet.
    'torrserver.trust.probe_failed':
      'Не удалось проверить сертификат - повторите попытку.',
    'torrserver.trust.retry': 'Повторить',
    'torrserver.handoff': 'Скачать TorrServe',
    'torrserver.handoff.error': 'Не удалось открыть страницу релиза',
    'torrserver.manual.unavailable':
      'Добавление недоступно: список источников ещё не подключён.',
    // Parsers+billing task §5.4: per-source rename/edit (inline form:
    // name + URL, Save/Cancel; invalid input keeps the form open).
    'torrserver.rename': 'Изменить',
    'torrserver.edit.name': 'Название',
    'torrserver.edit.url': 'Адрес сервера',
    'torrserver.edit.save': 'Сохранить',
    'torrserver.edit.cancel': 'Отмена',
    'torrserver.edit.invalid': 'Некорректные данные источника',
    'torrserver.edit.required': 'Укажите название и адрес сервера',
    // Mobile parsers-search task 3: search section (form, results, sort
    // chips, handoff outcome feedback: pending/added/error).
    'torrserver.search.title': 'Поиск раздач',
    'torrserver.search.placeholder': 'Название раздачи',
    'torrserver.search.submit': 'Искать',
    'torrserver.search.empty': 'Ничего не найдено',
    'torrserver.search.partial': 'Часть парсеров недоступна',
    'torrserver.search.download': 'Скачать',
    'torrserver.search.noSource': 'Выберите сервер TorrServer',
    'torrserver.search.sort.seeds': 'Сиды',
    'torrserver.search.sort.peers': 'Пиры',
    'torrserver.search.sort.date': 'Дата',
    'torrserver.search.sort.size': 'Размер',
    'torrserver.search.pending': 'Ищем…',
    'torrserver.search.added': 'Раздача отправлена в TorrServer',
    'torrserver.search.error': 'Не удалось отправить раздачу',
    // Greptile/CodeRabbit PR #91: registry unavailable is a distinct
    // retryable state, not an empty search.
    'torrserver.search.registryError':
      'Реестр парсеров недоступен - повторите поиск.',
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
    'omp.backend.title': 'OMP server',
    'omp.backend.not_authed': 'Not authenticated',
    'omp.backend.authed': 'Signed in',
    'omp.backend.logout': 'Sign out',
    'omp.backend.url.placeholder': 'http://address:port',
    'omp.backend.save': 'Save',
    'omp.backend.email.placeholder': 'email',
    'omp.backend.send_code': 'Send code',
    'omp.backend.code.placeholder': 'Email code',
    'omp.backend.verify': 'Sign in',
    'omp.backend.error.invalid_url': 'Invalid server address',
    'omp.backend.error.no_url': 'Save the server address first',
    'omp.backend.error.invalid_email': 'Invalid email',
    'omp.backend.error.invalid_code': 'Invalid code',
    'omp.backend.error.code_expired': 'Code expired - request a new one',
    'omp.backend.error.rate_limited': 'Too many requests - wait',
    'omp.backend.error.network': 'Network unavailable',
    'omp.backend.error.bad_response': 'Invalid server response',
    'omp.backend.error.http': 'Server error',
    'omp.backend.error.unknown': 'Sign-in failed',
    'omp.backend.sync.device_conflict':
      'Sync is paused: this device already belongs to another account',
    // Task 13: AuthModal credential flow (ADR-018: explicit submit only) and
    // the self_signed fingerprint confirmation (explicit Trust tap only).
    'auth.title': 'Sign-in required',
    'auth.login.placeholder': 'username',
    'auth.password.placeholder': 'password',
    'auth.error': 'Connection failed. Check the username and password.',
    'auth.pending': 'Connecting…',
    'auth.submit': 'Connect',
    'auth.cancel': 'Cancel',
    'torrserver.trust.title': 'Self-signed certificate',
    'torrserver.trust.fingerprint': 'Certificate fingerprint',
    'torrserver.trust.pending': 'Connecting…',
    'torrserver.trust.confirm': 'Trust',
    'torrserver.trust.error': 'Could not connect with the trusted certificate.',
    'torrserver.trust.cancel': 'Cancel',
    // Task 14: WiFi binding section (bind the active source to the current
    // SSID; SSID -> source list with unbind; hint when the SSID is
    // unavailable - permission denied / iOS / no native module).
    'torrserver.bind.title': 'Network binding',
    'torrserver.bind.action': 'Bind to current network',
    'torrserver.bind.empty': 'No bindings yet',
    'torrserver.bind.unbind': 'Unbind',
    'torrserver.bind.ssid_unavailable':
      'SSID unavailable: allow nearby devices or join Wi-Fi - bindings are off.',
    // Task 15: the special «Локальный движок» source entry (spec §5):
    // EngineManager health statuses + the ADR-018 §12 resource warning.
    'torrserver.local.title': 'Local engine',
    'torrserver.local.subtitle': 'Built-in OMP engine (rust-local)',
    'torrserver.local.enable': 'Enable',
    'torrserver.local.disable': 'Disable',
    'torrserver.local.pending': 'Please wait…',
    'torrserver.local.error': 'Could not switch the engine',
    'torrserver.local.status.healthy': 'Running',
    'torrserver.local.status.degraded': 'Starting…',
    'torrserver.local.status.unavailable': 'Off',
    'torrserver.local.resource':
      '⚠ The local engine uses CPU, RAM and battery - watch your torrent traffic.',
    // Task 16: explicit probe-failure state for the self_signed flow, the
    // TorrServe APK handoff (official releases page, no hardcoded version)
    // and the manual-add hint while discovery is not injected yet.
    'torrserver.trust.probe_failed':
      'Could not check the certificate - try again.',
    'torrserver.trust.retry': 'Retry',
    'torrserver.handoff': 'Download TorrServe',
    'torrserver.handoff.error': 'Could not open the release page',
    'torrserver.manual.unavailable':
      'Adding is unavailable: the source list is not connected yet.',
    // Parsers+billing task §5.4: per-source rename/edit (inline form:
    // name + URL, Save/Cancel; invalid input keeps the form open).
    'torrserver.rename': 'Edit',
    'torrserver.edit.name': 'Name',
    'torrserver.edit.url': 'Server address',
    'torrserver.edit.save': 'Save',
    'torrserver.edit.cancel': 'Cancel',
    'torrserver.edit.invalid': 'Invalid source data',
    'torrserver.edit.required': 'Enter a name and server address',
    // Mobile parsers-search task 3: search section (form, results, sort
    // chips, handoff outcome feedback: pending/added/error).
    'torrserver.search.title': 'Torrent search',
    'torrserver.search.placeholder': 'Torrent name',
    'torrserver.search.submit': 'Search',
    'torrserver.search.empty': 'Nothing found',
    'torrserver.search.partial': 'Some parsers unavailable',
    'torrserver.search.download': 'Download',
    'torrserver.search.noSource': 'Select a TorrServer server',
    'torrserver.search.sort.seeds': 'Seeds',
    'torrserver.search.sort.peers': 'Peers',
    'torrserver.search.sort.date': 'Date',
    'torrserver.search.sort.size': 'Size',
    'torrserver.search.pending': 'Searching…',
    'torrserver.search.added': 'Sent to TorrServer',
    'torrserver.search.error': 'Could not send the torrent',
    'torrserver.search.registryError': 'Parser registry unavailable - search again.',
  },
};