export const RATE: number;
export const KINDS: Record<string, { label: string; expect: 'pass' | 'block'; forceable?: boolean; codes: string[] }>;
export function samplesFor(kind: string, seed?: number): Float32Array;
export function encodeWav(samples: Float32Array, rate?: number): Uint8Array;
export function wavFor(kind: string, seed?: number): Uint8Array;
export function fakeMicSamples(seed?: number): Float32Array;
