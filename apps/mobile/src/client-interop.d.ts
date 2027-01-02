// apps/client tmdb client reads localStorage defensively (browserStorage());
// RN has no localStorage. Minimal structural declaration so the shared
// client type-checks under apps/mobile tsconfig (types: []); the runtime
// typeof guard in client.ts returns null and cache degrades to memory-only
// unless an explicit StorageLike is injected.
declare const localStorage:
  | { getItem(key: string): string | null; setItem(key: string, value: string): void }
  | undefined;

// RN 0.89 ships generated types for the public entry but not for this deep
// import path used by codegenNativeComponent (Fabric component spec).
declare module 'react-native/Libraries/Utilities/codegenNativeComponent' {
  import type { HostComponent } from 'react-native';
  interface NativeComponentOptions {
    interfaceOnly?: boolean;
    paperComponentName?: string;
    paperComponentNameDeprecated?: string;
    excludedPlatforms?: ReadonlyArray<'iOS' | 'android'>;
  }
  function codegenNativeComponent<Props extends object>(
    componentName: string,
    options?: NativeComponentOptions,
  ): HostComponent<Props>;
  export default codegenNativeComponent;
}