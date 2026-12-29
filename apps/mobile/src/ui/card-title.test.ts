// card-title tests (design pass 2026-12-29, simplified follow-up): fixed
// character-budget truncation on word boundaries, no mid-word cuts.
import { describe, expect, it } from 'vitest';
import { truncateByWords } from './card-title';

describe('truncateByWords', () => {
  it('returns titles within the budget unchanged', () => {
    expect(truncateByWords('Гарри Поттер', 32)).toBe('Гарри Поттер');
    expect(truncateByWords('1234567890', 10)).toBe('1234567890');
  });

  it('cuts on the last word boundary inside the budget and appends one ellipsis', () => {
    const out = truncateByWords('Закон и порядок. Специальный корпус', 32);
    expect(out).toBe('Закон и порядок. Специальный…');
    expect(out.length).toBeLessThanOrEqual(32);
  });

  it('drops trailing punctuation and spaces before the ellipsis', () => {
    expect(truncateByWords('Хорошие времена, плохие времена', 20)).toBe('Хорошие времена…');
    expect(truncateByWords('Слово, другое слово', 12)).toBe('Слово…');
  });

  it('never splits a single long word: returns it unchanged', () => {
    expect(truncateByWords('Суперкалифрагилистикэкспиалидошс', 10)).toBe(
      'Суперкалифрагилистикэкспиалидошс',
    );
    // The budget falls inside the first word -> no cut at all.
    expect(truncateByWords('Оченьдлинноесловобезпробелов и хвост', 12)).toBe(
      'Оченьдлинноесловобезпробелов и хвост',
    );
  });

  it('handles tiny budgets', () => {
    expect(truncateByWords('Текст', 0)).toBe('…');
    expect(truncateByWords('Текст', 1)).toBe('Текст');
  });
});
