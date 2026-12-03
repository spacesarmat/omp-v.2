/**
 * Базовые типы ядра.
 *
 * Правило проекта: ни один файл ядра не импортирует код приложений и не знает
 * про DOM, Android или конкретную платформу. Всё платформенное приходит снаружи
 * через PlatformEnv / адаптеры.
 */

/** Идентификаторы целевых платформ. Новые платформы добавляются только здесь. */
export type PlatformId = 'android-phone' | 'android-tv' | 'webos' | 'tizen' | 'ios';

/** Форм-фактор определяет модель ввода и плотность интерфейса. */
export type FormFactor = 'touch' | 'tv';

/** Способы ввода, которые может поддерживать приложение. */
export type InputMethod = 'touch' | 'mouse' | 'remote' | 'keyboard';

/** Результат определения платформы. */
export interface PlatformDescriptor {
  id: PlatformId;
  formFactor: FormFactor;
  /** Человекочитаемое имя — используется в логах и диагностике. */
  name: string;
  /** Версия ОС, если её удалось определить (например, "4.0" или "8.0.0"). */
  osVersion: string | null;
}

/** Что реально доступно на текущем устройстве. */
export interface Capabilities {
  inputs: InputMethod[];
  /** Есть ли навигация фокусом (D-pad / стрелки пульта). */
  focusNavigation: boolean;
  storageAvailable: boolean;
}

/** Минимальные данные об окружении, по которым определяется платформа. */
export interface PlatformEnv {
  userAgent: string;
  /** Признак присутствия webOS API (window.webOS) на LG. */
  hasWebOS?: boolean;
  /** Признак присутствия Tizen API (window.tizen) на Samsung. */
  hasTizen?: boolean;
}

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'silent';
