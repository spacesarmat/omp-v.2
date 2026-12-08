import { validateEventEnvelope, type EventEnvelope } from '@omp/event-contracts';
import {
  NOOP_LOGGER,
  type ErrorRecorder,
  type Logger,
  type OmpError,
} from '@omp/diagnostics';

const SCOPE = 'event-bus';

export type EventHandler = (event: EventEnvelope) => void | Promise<void>;

export type PublishResult =
  | { ok: true; delivered: number }
  | { ok: false; error: OmpError };

export interface EventBusOptions {
  logger?: Logger;
  errorRecorder?: ErrorRecorder;
}

/**
 * Typed in-memory event bus with JSON Schema validation and handler
 * isolation.
 *
 * Dispatch semantics (fire-and-forget): publish() validates the envelope,
 * then invokes handlers synchronously in subscription order. A handler that
 * throws synchronously is caught, recorded (HANDLER_ERROR) and the dispatch
 * continues with the next handler. A handler returning a Promise (or any
 * thenable) is NOT awaited; its rejection is recorded asynchronously
 * (HANDLER_ERROR) and does not affect publish()'s return value.
 */
export class EventBus {
  readonly #handlers = new Map<string, EventHandler[]>();
  readonly #logger: Logger;
  readonly #errorRecorder?: ErrorRecorder;

  constructor(options: EventBusOptions = {}) {
    this.#logger = options.logger ?? NOOP_LOGGER;
    this.#errorRecorder = options.errorRecorder;
  }

  subscribe(type: string, handler: EventHandler): () => void {
    const list = this.#handlers.get(type);
    if (list === undefined) {
      this.#handlers.set(type, [handler]);
    } else {
      list.push(handler);
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.#handlers.get(type);
      if (current === undefined) return;
      const index = current.indexOf(handler);
      if (index !== -1) current.splice(index, 1);
      if (current.length === 0) this.#handlers.delete(type);
    };
  }

  publish(envelope: unknown): PublishResult {
    const validation = validateEventEnvelope(envelope);
    if (!validation.valid) {
      const error: OmpError = {
        code: 'EVENT_INVALID',
        message: validation.errors.join('; '),
        details: { errors: validation.errors },
      };
      this.#errorRecorder?.record(error);
      this.#logger.error(SCOPE, error.message, error);
      return { ok: false, error };
    }

    const event = validation.value;
    const handlers = this.#handlers.get(event.type);
    if (handlers === undefined || handlers.length === 0) {
      return { ok: true, delivered: 0 };
    }

    // Snapshot: a handler may unsubscribe/resubscribe during dispatch.
    const snapshot = [...handlers];
    let delivered = 0;
    for (let index = 0; index < snapshot.length; index += 1) {
      const handler = snapshot[index];
      if (handler === undefined) continue;
      delivered += 1;
      try {
        const outcome = handler(event);
        // Promise.resolve() normalizes native promises AND foreign thenables
        // (cross-realm objects, custom { then }); attaching .catch ensures a
        // rejection is recorded instead of surfacing as an unhandled
        // rejection.
        void Promise.resolve(outcome).catch((reason: unknown) => {
          this.#recordHandlerError(event.type, index, reason);
        });
      } catch (thrown) {
        this.#recordHandlerError(event.type, index, thrown);
      }
    }
    return { ok: true, delivered };
  }

  handlerCount(type: string): number {
    return this.#handlers.get(type)?.length ?? 0;
  }

  #recordHandlerError(
    type: string,
    handlerIndex: number,
    reason: unknown,
  ): void {
    const message = reason instanceof Error ? reason.message : String(reason);
    const error: OmpError = {
      code: 'HANDLER_ERROR',
      message: `handler for event type '${type}' failed: ${message}`,
      details: { type, handlerIndex, message },
    };
    this.#errorRecorder?.record(error);
    this.#logger.error(SCOPE, error.message, error);
  }
}