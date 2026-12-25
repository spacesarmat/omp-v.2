// apps/client tmdb client reads localStorage defensively (browserStorage());
// RN has no localStorage. Minimal structural declaration so the shared
// client type-checks under apps/mobile tsconfig (types: []); the runtime
// typeof guard in client.ts returns null and cache degrades to memory-only
// unless an explicit StorageLike is injected.
declare const localStorage:
  | { getItem(key: string): string | null; setItem(key: string, value: string): void }
  | undefined;