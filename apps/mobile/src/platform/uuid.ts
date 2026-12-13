/**
 * Hermes-compatible UUID v4 generator (KJ follow-up, PR #28 review).
 *
 * KJ: the core event bridge must stay environment-agnostic (no DOM/Hermes
 * globals), and the reported Hermes runtime has NO `crypto.randomUUID`
 * (react-native 0.89 polyfills no WebCrypto global either — verified against
 * the installed package: no `getRandomValues`/`randomUUID` anywhere in
 * react-native). The bridge therefore accepts an injected `uuidProvider`
 * (`EventBridgeDeps.uuidProvider`, core/engine-manager), and the mobile
 * composition root (app/engine.ts) supplies this implementation.
 *
 * The generator produces RFC 4122 version-4 UUIDs in the standard
 * 36-character lowercase-hex form (same shape as crypto.randomUUID()).
 * Randomness source: `crypto.getRandomValues` when the runtime provides it
 * (defensive: newer runtimes or polyfills), otherwise `Math.random`.
 * Event-envelope ids are correlation identifiers, NOT security tokens, so
 * the Math.random fallback is acceptable here; if cryptographic randomness
 * is ever required for ids, wire a native CSPRNG via the TurboModule
 * instead of strengthening this helper.
 */

const HEX: string[] = Array.from({ length: 256 }, (_unused, i) =>
  i.toString(16).padStart(2, '0'),
);

/** Fills 16 bytes from the best source available on this runtime. */
function fillRandomBytes(bytes: Uint8Array): void {
  const cryptoObj = globalThis.crypto as
    | { getRandomValues?: (array: Uint8Array) => Uint8Array }
    | undefined;
  if (
    cryptoObj !== undefined &&
    typeof cryptoObj.getRandomValues === 'function'
  ) {
    cryptoObj.getRandomValues(bytes);
    return;
  }
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
}

/** Generates one RFC 4122 version-4 UUID (36-char lowercase-hex form). */
export function uuidV4(): string {
  const bytes = new Uint8Array(16);
  fillRandomBytes(bytes);
  // Version 4 + RFC 4122 variant bits (mirrors crypto.randomUUID() output).
  // (?? 0 guards: noUncheckedIndexedAccess types Uint8Array reads as
  // number | undefined; a freshly allocated 16-byte array is fully defined.)
  const b6 = bytes[6] ?? 0;
  const b8 = bytes[8] ?? 0;
  bytes[6] = (b6 & 0x0f) | 0x40;
  bytes[8] = (b8 & 0x3f) | 0x80;
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    if (i === 4 || i === 6 || i === 8 || i === 10) out += '-';
    out += HEX[bytes[i] ?? 0];
  }
  return out;
}