/**
 * Последовательный запуск асинхронных шагов.
 *
 * Замена async/await: на webOS 4 (Chromium 53) синтаксис async/await ещё не
 * поддерживается, а сборщик не транспилирует код. Промисы поддерживаются
 * везде, поэтому все цепочки в ядре строятся на них.
 */
export function sequence<T>(
  items: T[],
  worker: (item: T, index: number) => void | Promise<void>,
): Promise<void> {
  let chain: Promise<void> = Promise.resolve();

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const index = i;
    if (item === undefined || item === null) continue;
    chain = chain.then(() => worker(item, index));
  }

  return chain;
}
