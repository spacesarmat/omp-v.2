import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateModuleManifest } from './validate.js';

const minimalManifest = {
  id: 'org.omp.test.module',
  version: '0.1.0',
  apiVersion: 0,
  platforms: ['windows'],
  entryPoint: './dist/index.js',
};

describe('validateModuleManifest', () => {
  it('validates a minimal valid manifest', () => {
    const result = validateModuleManifest(minimalManifest);
    expect(result.valid).toBe(true);
  });

  it('rejects single-segment id', () => {
    const result = validateModuleManifest({
      ...minimalManifest,
      id: 'module',
    });
    expect(result.valid).toBe(false);
  });

  it('rejects missing entryPoint', () => {
    const withoutEntryPoint = {
      id: minimalManifest.id,
      version: minimalManifest.version,
      apiVersion: minimalManifest.apiVersion,
      platforms: minimalManifest.platforms,
    };
    const result = validateModuleManifest(withoutEntryPoint);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.some((e) => e.includes('entryPoint'))).toBe(true);
    }
  });

  it('rejects empty platforms array', () => {
    const result = validateModuleManifest({
      ...minimalManifest,
      platforms: [],
    });
    expect(result.valid).toBe(false);
  });

  it('rejects unknown platform value', () => {
    const result = validateModuleManifest({
      ...minimalManifest,
      platforms: ['linux'],
    });
    expect(result.valid).toBe(false);
  });

  it('rejects invalid entryPoint', () => {
    const result = validateModuleManifest({
      ...minimalManifest,
      entryPoint: 'dist/index.js',
    });
    expect(result.valid).toBe(false);
  });

  it('rejects non-semver version', () => {
    const result = validateModuleManifest({
      ...minimalManifest,
      version: '1.0',
    });
    expect(result.valid).toBe(false);
  });

  it('rejects additional property', () => {
    const result = validateModuleManifest({
      ...minimalManifest,
      extra: true,
    });
    expect(result.valid).toBe(false);
  });

  it('accepts dependencies and capabilities', () => {
    const result = validateModuleManifest({
      ...minimalManifest,
      dependencies: [{ id: 'org.omp.dep', version: '^1.0.0' }],
      capabilities: ['omp.network.outbound'],
    });
    expect(result.valid).toBe(true);
  });

  it('rejects invalid capability token', () => {
    const result = validateModuleManifest({
      ...minimalManifest,
      capabilities: ['Bad Token'],
    });
    expect(result.valid).toBe(false);
  });

  it('rejects non-plain objects (class instances)', () => {
    // ajv's `type: object` accepts class instances; the boundary guard must
    // reject them so only plain objects are valid manifests.
    class HostileManifest {
      id = minimalManifest.id;
      version = minimalManifest.version;
      apiVersion = minimalManifest.apiVersion;
      platforms = minimalManifest.platforms;
      entryPoint = minimalManifest.entryPoint;
    }
    const result = validateModuleManifest(new HostileManifest());
    expect(result.valid).toBe(false);
  });

  it('rejects arrays', () => {
    const result = validateModuleManifest([minimalManifest]);
    expect(result.valid).toBe(false);
  });

  it('validates the repository manifest example', () => {
    const url = new URL(
      '../../../examples/module-manifest.example.json',
      import.meta.url,
    );
    const example: unknown = JSON.parse(readFileSync(url, 'utf8'));
    const result = validateModuleManifest(example);
    expect(result.valid).toBe(true);
  });
});
