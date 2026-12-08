import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ErrorRecorder } from '@omp/diagnostics';
import type { EventEnvelope } from '@omp/event-contracts';
import { EventBus } from './event-bus.js';

const baseEnvelope = {
  type: 'org.omp.test.event',
  schemaVersion: 1,
  source: 'org.omp.test.sender',
  timestamp: '2026-12-08T00:00:00Z',
};

describe('EventBus', () => {
  it('publishes valid envelope to subscribers', () => {
    const bus = new EventBus();
    const received: EventEnvelope[] = [];
    bus.subscribe(baseEnvelope.type, (event) => {
      received.push(event);
    });
    const result = bus.publish({ ...baseEnvelope });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.delivered).toBe(1);
    }
    expect(received).toHaveLength(1);
    expect(received[0]?.type).toBe(baseEnvelope.type);
  });

  it('rejects invalid envelope with EVENT_INVALID', () => {
    const bus = new EventBus();
    let calls = 0;
    bus.subscribe('org.omp.test.event', () => {
      calls += 1;
    });
    const result = bus.publish({ type: 'BAD' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('EVENT_INVALID');
    }
    expect(calls).toBe(0);
  });

  it('isolates synchronous handler errors', () => {
    const recorder = new ErrorRecorder();
    const bus = new EventBus({ errorRecorder: recorder });
    let secondCalled = 0;
    bus.subscribe(baseEnvelope.type, () => {
      throw new Error('sync boom');
    });
    bus.subscribe(baseEnvelope.type, () => {
      secondCalled += 1;
    });
    const result = bus.publish({ ...baseEnvelope });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.delivered).toBe(2);
    }
    expect(secondCalled).toBe(1);
    expect(recorder.items.some((e) => e.code === 'HANDLER_ERROR')).toBe(
      true,
    );
  });

  it('records async handler rejection without blocking', async () => {
    const recorder = new ErrorRecorder();
    const bus = new EventBus({ errorRecorder: recorder });
    bus.subscribe(baseEnvelope.type, async () => {
      throw new Error('async boom');
    });
    const result = bus.publish({ ...baseEnvelope });
    expect(result.ok).toBe(true);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(recorder.items.some((e) => e.code === 'HANDLER_ERROR')).toBe(
      true,
    );
  });

  it('records rejection from non-native thenable handlers', async () => {
    // A handler returning a cross-realm/custom thenable must not escape as an
    // unhandled rejection: its rejection is recorded like a native one.
    const recorder = new ErrorRecorder();
    const bus = new EventBus({ errorRecorder: recorder });
    const thenable = {
      then: (
        _onFulfilled: unknown,
        onRejected: (reason: unknown) => void,
      ): void => {
        onRejected(new Error('thenable boom'));
      },
    };
    bus.subscribe(
      baseEnvelope.type,
      () => thenable as unknown as Promise<void>,
    );
    const result = bus.publish({ ...baseEnvelope });
    expect(result.ok).toBe(true);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(recorder.items.some((e) => e.code === 'HANDLER_ERROR')).toBe(true);
  });

  it('unsubscribe removes handler (idempotent)', () => {
    const bus = new EventBus();
    let calls = 0;
    const unsubscribe = bus.subscribe(baseEnvelope.type, () => {
      calls += 1;
    });
    unsubscribe();
    unsubscribe();
    const result = bus.publish({ ...baseEnvelope });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.delivered).toBe(0);
    }
    expect(calls).toBe(0);
  });

  it('delivers in subscription order', () => {
    const bus = new EventBus();
    const order: number[] = [];
    bus.subscribe(baseEnvelope.type, () => {
      order.push(0);
    });
    bus.subscribe(baseEnvelope.type, () => {
      order.push(1);
    });
    bus.subscribe(baseEnvelope.type, () => {
      order.push(2);
    });
    bus.publish({ ...baseEnvelope });
    expect(order).toEqual([0, 1, 2]);
  });

  it('counts handlers per type', () => {
    const bus = new EventBus();
    expect(bus.handlerCount(baseEnvelope.type)).toBe(0);
    const unsubscribe = bus.subscribe(baseEnvelope.type, () => {});
    bus.subscribe(baseEnvelope.type, () => {});
    expect(bus.handlerCount(baseEnvelope.type)).toBe(2);
    unsubscribe();
    expect(bus.handlerCount(baseEnvelope.type)).toBe(1);
  });

  it('validates the repository example', () => {
    const url = new URL(
      '../../../examples/event-envelope.example.json',
      import.meta.url,
    );
    const example: unknown = JSON.parse(readFileSync(url, 'utf8'));
    const bus = new EventBus();
    const received: EventEnvelope[] = [];
    const type = (example as { type: string }).type;
    bus.subscribe(type, (event) => {
      received.push(event);
    });
    const result = bus.publish(example);
    expect(result.ok).toBe(true);
    expect(received).toHaveLength(1);
  });
});