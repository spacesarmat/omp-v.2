import type { LogLevel } from '../types.ts';

export interface LogRecord {
  time: number;
  level: Exclude<LogLevel, 'silent'>;
  scope: string;
  message: string;
  data?: unknown;
}

export type LogSink = (record: LogRecord) => void;

export interface Logger {
  trace(message: string, data?: unknown): void;
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
  /** Дочерний логгер с уточнённой областью: "player" -> "player:vod". */
  child(scope: string): Logger;
}

/**
 * Фабрика логгеров. Сама умеет логировать (делегирует корневому логгеру),
 * поэтому `app.log.info(...)` и `app.log.child('ext').warn(...)` оба валидны.
 */
export interface LoggerFactory extends Logger {
  root: Logger;
  setLevel(level: LogLevel): void;
  setSink(sink: LogSink): void;
}

const ORDER: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  silent: 100,
};

/** Sink по умолчанию: консоль устройства. На ТВ консоль видна в devtools/логах. */
export function consoleSink(record: LogRecord): void {
  const line = '[omp][' + record.scope + '] ' + record.message;
  if (record.data === undefined) {
    console[record.level](line);
  } else {
    console[record.level](line, record.data);
  }
}

export interface LoggerOptions {
  scope?: string;
  level?: LogLevel;
  sink?: LogSink;
  /** Дополнительный фильтр по области (например, "player"). */
  filter?: string | null;
}

export function createLogger(options?: LoggerOptions): LoggerFactory {
  const opts = options ? options : {};
  let level: LogLevel = opts.level ? opts.level : 'info';
  let sink: LogSink = opts.sink ? opts.sink : consoleSink;
  const filter = opts.filter ? opts.filter : null;
  const baseScope = opts.scope ? opts.scope : 'app';

  const make = (scope: string): Logger => {
    const write = (recordLevel: Exclude<LogLevel, 'silent'>, message: string, data?: unknown) => {
      if (ORDER[recordLevel] < ORDER[level]) return;
      if (filter && scope.indexOf(filter) !== 0) return;
      const record: LogRecord = { time: Date.now(), level: recordLevel, scope, message };
      if (data !== undefined) record.data = data;
      try {
        sink(record);
      } catch (sinkError) {
        // Сбой sink не должен ломать bookkeeping запуска/остановки модулей:
        // повторного вызова этого же sink не делаем (иначе петля ошибок).
        void sinkError;
      }
    };

    return {
      trace: (message, data) => write('trace', message, data),
      debug: (message, data) => write('debug', message, data),
      info: (message, data) => write('info', message, data),
      warn: (message, data) => write('warn', message, data),
      error: (message, data) => write('error', message, data),
      child: (childScope) => make(scope + ':' + childScope),
    };
  };

  const root = make(baseScope);

  return {
    root,
    trace: (message, data) => root.trace(message, data),
    debug: (message, data) => root.debug(message, data),
    info: (message, data) => root.info(message, data),
    warn: (message, data) => root.warn(message, data),
    error: (message, data) => root.error(message, data),
    child: (scope) => make(baseScope + ':' + scope),
    setLevel: (next) => {
      level = next;
    },
    setSink: (next) => {
      sink = next;
    },
  };
}
