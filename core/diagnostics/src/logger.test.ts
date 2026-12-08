import { describe, expect, it, vi } from 'vitest';
import { ConsoleLogger, NOOP_LOGGER } from './logger.js';

describe('ConsoleLogger', () => {
  it('writes info lines via the log writer', () => {
    const lines: string[] = [];
    const logger = new ConsoleLogger({
      log: (s) => lines.push(s),
      warn: () => {},
      error: () => {},
    });
    logger.info('test.scope', 'hello');
    expect(lines).toEqual(['[INFO] [test.scope] hello']);
  });

  it('includes the formatted error in error lines', () => {
    const errors: string[] = [];
    const logger = new ConsoleLogger({
      log: () => {},
      warn: () => {},
      error: (s) => errors.push(s),
    });
    logger.error('test.scope', 'registration failed', {
      code: 'MANIFEST_INVALID',
      message: 'bad id',
    });
    expect(errors).toEqual([
      '[ERROR] [test.scope] registration failed MANIFEST_INVALID: bad id',
    ]);
  });

  it('serializes context into the line', () => {
    const lines: string[] = [];
    const logger = new ConsoleLogger({
      log: (s) => lines.push(s),
      warn: () => {},
      error: () => {},
    });
    logger.info('test.scope', 'with context', { moduleId: 'org.omp.x' });
    expect(lines[0]).toBe(
      '[INFO] [test.scope] with context {"moduleId":"org.omp.x"}',
    );
  });

  it('NOOP_LOGGER discards everything', () => {
    const logSpy = vi.spyOn(console, 'log');
    const warnSpy = vi.spyOn(console, 'warn');
    const errorSpy = vi.spyOn(console, 'error');
    NOOP_LOGGER.debug('s', 'm');
    NOOP_LOGGER.info('s', 'm', { a: 1 });
    NOOP_LOGGER.warn('s', 'm');
    NOOP_LOGGER.error('s', 'm', { code: 'X', message: 'y' });
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
