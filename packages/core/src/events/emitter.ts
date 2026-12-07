/** Слушатель события. */
export type Listener<T> = (payload: T) => void;

export type EventMap = Record<string, unknown>;

/** Отписка от события. Идемпотентна. */
export type Unsubscribe = () => void;

/**
 * Типизированный эмиттер событий. Без зависимостей и без DOM.
 *
 * const bus = new Emitter<{ 'app:ready': { at: number } }>();
 * const off = bus.on('app:ready', (payload) => console.log(payload.at));
 *
 * ВАЖНО (совместимость с ТВ на Chromium 56): поля класса инициализируются
 * в конструкторе, а не через class fields — иначе код не запустится на
 * Tizen 4 / webOS 4. См. docs/CONVENTIONS.md.
 */
export class Emitter<Events extends EventMap> {
  private listeners: Map<keyof Events, Listener<never>[]>;

  constructor() {
    this.listeners = new Map();
  }

  on<K extends keyof Events>(type: K, listener: Listener<Events[K]>): Unsubscribe {
    const existing = this.listeners.get(type);
    const bucket: Listener<never>[] = existing ? existing : [];
    bucket.push(listener as Listener<never>);
    this.listeners.set(type, bucket);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.off(type, listener);
    };
  }

  once<K extends keyof Events>(type: K, listener: Listener<Events[K]>): Unsubscribe {
    // Метка "выполнен" ставится ДО вызова listener: если этот же listener
    // подписан ещё раз (например, повторно через once) или emit попал в
    // снимок дважды, второй вызов отбрасывается.
    let fired = false;
    let off: Unsubscribe;
    off = this.on(type, (payload) => {
      if (fired) return;
      fired = true;
      off();
      listener(payload);
    });
    return off;
  }

  off<K extends keyof Events>(type: K, listener: Listener<Events[K]>): void {
    const bucket = this.listeners.get(type);
    if (!bucket) return;
    const index = bucket.indexOf(listener as Listener<never>);
    if (index >= 0) bucket.splice(index, 1);
    if (bucket.length === 0) this.listeners.delete(type);
  }

  emit<K extends keyof Events>(type: K, payload: Events[K]): void {
    const bucket = this.listeners.get(type);
    if (!bucket) return;
    // Копия — чтобы подписка/отписка во время рассылки не ломала обход.
    const snapshot = bucket.slice();
    for (let i = 0; i < snapshot.length; i += 1) {
      const listener = snapshot[i];
      if (!listener) continue;
      try {
        (listener as Listener<Events[K]>)(payload);
      } catch (error) {
        // Один упавший слушатель не должен останавливать остальные.
        console.error('[omp:events] listener failed for "' + String(type) + '"', error);
      }
    }
  }

  listenerCount<K extends keyof Events>(type: K): number {
    const bucket = this.listeners.get(type);
    return bucket ? bucket.length : 0;
  }

  clear(): void {
    this.listeners.clear();
  }
}
