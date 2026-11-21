// Types for the Emscripten output of scripts/build_pendant_wasm.mjs (firmware/pendant -> WebAssembly).
export interface PendantCoreModule {
  cwrap(name: string, ret: 'string' | 'number' | null, args: Array<'string' | 'number'>): (...a: unknown[]) => unknown;
  HEAPU8: Uint8Array;
  _malloc(n: number): number;
  _free(p: number): void;
}
export default function createPendantCore(opts?: Record<string, unknown>): Promise<PendantCoreModule>;
