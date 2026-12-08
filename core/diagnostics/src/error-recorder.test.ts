import { describe, expect, it } from 'vitest';
import { ErrorRecorder } from './error-recorder.js';
import { formatError } from './logger.js';

describe('ErrorRecorder', () => {
  it('records errors up to capacity', () => {
    const recorder = new ErrorRecorder();
    for (let i = 0; i < 100; i += 1) {
      recorder.record({ code: 'E', message: `m${i}` });
    }
    expect(recorder.items.length).toBe(100);
  });

  it('drops the oldest when exceeding capacity', () => {
    const recorder = new ErrorRecorder();
    for (let i = 0; i < 101; i += 1) {
      recorder.record({ code: 'E', message: `m${i}` });
    }
    expect(recorder.items.length).toBe(100);
    expect(recorder.items[0]?.message).toBe('m1');
  });

  it('clear() empties the recorder', () => {
    const recorder = new ErrorRecorder();
    recorder.record({ code: 'E', message: 'm' });
    recorder.clear();
    expect(recorder.items.length).toBe(0);
  });
});

describe('formatError', () => {
  it('formats code and message', () => {
    expect(formatError({ code: 'TIMEOUT', message: 'init timed out' })).toBe(
      'TIMEOUT: init timed out',
    );
  });

  it('adds module suffix when moduleId present', () => {
    expect(
      formatError({ code: 'TIMEOUT', message: 't', moduleId: 'org.omp.x' }),
    ).toBe('TIMEOUT: t (module=org.omp.x)');
  });
});
