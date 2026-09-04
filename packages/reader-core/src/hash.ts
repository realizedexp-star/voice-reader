/** Dependency-free FNV-1a 64-bit hash (hex). Good enough for cache keys and
 *  content fingerprints; deliberately not crypto. */

export function fnv1a(input: string): string {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    h ^= BigInt(input.charCodeAt(i));
    h = (h * prime) & mask;
  }
  return h.toString(16).padStart(16, '0');
}

export function hashString(input: string): string {
  return fnv1a(input);
}

/** Hash for a joined list of parts (cache keys). */
export function cacheKey(...parts: string[]): string {
  return fnv1a(parts.join('\u0000'));
}
