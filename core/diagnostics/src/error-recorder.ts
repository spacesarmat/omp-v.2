import type { OmpError } from './logger.js';

const DEFAULT_CAPACITY = 100;

export class ErrorRecorder {
  readonly #items: OmpError[] = [];
  readonly #capacity: number;

  constructor(capacity: number = DEFAULT_CAPACITY) {
    this.#capacity = capacity;
  }

  record(error: OmpError): void {
    this.#items.push(error);
    if (this.#items.length > this.#capacity) {
      this.#items.shift();
    }
  }

  get items(): readonly OmpError[] {
    return this.#items;
  }

  clear(): void {
    this.#items.length = 0;
  }
}
