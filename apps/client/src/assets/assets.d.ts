// Vite asset imports (Chromium 53 TV baseline — no vite/client types in
// this tsconfig, so the module shapes are declared locally).
declare module '*.svg' {
  const src: string;
  export default src;
}
