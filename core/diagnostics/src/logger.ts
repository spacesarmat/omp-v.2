export interface OmpError {
  code: string;
  message: string;
  moduleId?: string;
  details?: Record<string, unknown>;
}

export interface Logger {
  debug(
    scope: string,
    message: string,
    context?: Record<string, unknown>,
  ): void;
  info(
    scope: string,
    message: string,
    context?: Record<string, unknown>,
  ): void;
  warn(
    scope: string,
    message: string,
    context?: Record<string, unknown>,
  ): void;
  error(
    scope: string,
    message: string,
    error?: OmpError,
    context?: Record<string, unknown>,
  ): void;
}

export function formatError(error: OmpError): string {
  let out = `${error.code}: ${error.message}`;
  if (error.moduleId !== undefined) out += ` (module=${error.moduleId})`;
  if (error.details !== undefined) out += ` ${JSON.stringify(error.details)}`;
  return out;
}

interface Writers {
  log: (line: string) => void;
  warn: (line: string) => void;
  error: (line: string) => void;
}

const defaultWriters: Writers = {
  log: (line) => console.log(line),
  warn: (line) => console.warn(line),
  error: (line) => console.error(line),
};

function formatLine(
  level: string,
  scope: string,
  message: string,
  error?: OmpError,
  context?: Record<string, unknown>,
): string {
  let line = `[${level}] [${scope}] ${message}`;
  if (error !== undefined) line += ` ${formatError(error)}`;
  if (context !== undefined) line += ` ${JSON.stringify(context)}`;
  return line;
}

export class ConsoleLogger implements Logger {
  readonly #writers: Writers;

  constructor(writers?: Partial<Writers>) {
    this.#writers = { ...defaultWriters, ...writers };
  }

  debug(
    scope: string,
    message: string,
    context?: Record<string, unknown>,
  ): void {
    this.#writers.log(formatLine('DEBUG', scope, message, undefined, context));
  }

  info(
    scope: string,
    message: string,
    context?: Record<string, unknown>,
  ): void {
    this.#writers.log(formatLine('INFO', scope, message, undefined, context));
  }

  warn(
    scope: string,
    message: string,
    context?: Record<string, unknown>,
  ): void {
    this.#writers.warn(formatLine('WARN', scope, message, undefined, context));
  }

  error(
    scope: string,
    message: string,
    error?: OmpError,
    context?: Record<string, unknown>,
  ): void {
    this.#writers.error(
      formatLine('ERROR', scope, message, error, context),
    );
  }
}

export const NOOP_LOGGER: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
