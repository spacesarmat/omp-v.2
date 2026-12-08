import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateEventEnvelope } from './validate.js';

const minimalEnvelope = {
  type: 'org.omp.test.event',
  schemaVersion: 1,
  source: 'org.omp.test.sender',
  timestamp: '2026-12-08T00:00:00Z',
};

describe('validateEventEnvelope', () => {
  it('validates a minimal envelope', () => {
    const result = validateEventEnvelope(minimalEnvelope);
    expect(result.valid).toBe(true);
  });

  it('rejects missing required field', () => {
    const withoutSource = {
      type: minimalEnvelope.type,
      schemaVersion: minimalEnvelope.schemaVersion,
      timestamp: minimalEnvelope.timestamp,
    };
    const result = validateEventEnvelope(withoutSource);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.some((e) => e.includes('source'))).toBe(true);
    }
  });

  it('rejects malformed timestamp', () => {
    const result = validateEventEnvelope({
      ...minimalEnvelope,
      timestamp: 'not-a-date',
    });
    expect(result.valid).toBe(false);
  });

  it('rejects naive local timestamp without offset', () => {
    // Review Focus #4: ajv-formats date-time (strict) must reject naive
    // local strings without a timezone offset, not just garbage.
    const result = validateEventEnvelope({
      ...minimalEnvelope,
      timestamp: '2026-12-08T00:00:00',
    });
    expect(result.valid).toBe(false);
  });

  it('rejects additional property', () => {
    const result = validateEventEnvelope({ ...minimalEnvelope, extra: 1 });
    expect(result.valid).toBe(false);
  });

  it('rejects wrong schemaVersion type', () => {
    const result = validateEventEnvelope({
      ...minimalEnvelope,
      schemaVersion: '1',
    });
    expect(result.valid).toBe(false);
  });

  it('rejects non-plain objects (class instances)', () => {
    // ajv's `type: object` accepts class instances; the boundary guard must
    // reject them so only plain objects are valid envelopes.
    class HostileEnvelope {
      type = minimalEnvelope.type;
      schemaVersion = minimalEnvelope.schemaVersion;
      source = minimalEnvelope.source;
      timestamp = minimalEnvelope.timestamp;
    }
    const result = validateEventEnvelope(new HostileEnvelope());
    expect(result.valid).toBe(false);
  });

  it('rejects arrays', () => {
    const result = validateEventEnvelope([minimalEnvelope]);
    expect(result.valid).toBe(false);
  });

  it('validates the repository example', () => {
    const url = new URL(
      '../../../examples/event-envelope.example.json',
      import.meta.url,
    );
    const example: unknown = JSON.parse(readFileSync(url, 'utf8'));
    const result = validateEventEnvelope(example);
    expect(result.valid).toBe(true);
  });
});
