/**
 * Токены сервисов приложения.
 *
 * Модули не импортируют друг друга напрямую: они договариваются через
 * сервисы и события. Строковые токены собраны в одном файле, чтобы не
 * расползлись «магические» строки.
 */
export const PLATFORM_SERVICE = 'platform.web';
export const TOAST_SERVICE = 'ui.toast';
export const NAVIGATION_SERVICE = 'ui.navigation';
