/**
 * Estimated list prices, USD per 1M characters. These move fast — see
 * docs/TTS_PROVIDERS.md for the sources and how to update. Costs are
 * estimates for planning only; always verify against the provider's current
 * pricing page.
 */
export const COST_PER_1M_CHARS: Record<string, number> = {
  azure: 16, // Azure Neural voices, pay-as-you-go (free tier 0.5M chars/mo)
  google: 16, // Google Neural2 (Studio voices ~30; see docs)
  elevenlabs: 180, // ≈ Creator plan, ~1 credit/char ($22 / 121k credits)
  playht: 300, // PlayHT standard voices, rough public estimate
  mock: 0,
  'browser-speech': 0,
};

/**
 * USD per 1M *UTF-8 bytes* of input text, for providers that bill by input
 * size in bytes rather than by character. Fish Audio publishes its TTS prices
 * this way (~1M bytes ≈ 180k English words ≈ 12 hours of speech).
 */
export const COST_PER_1M_BYTES: Record<string, number> = {
  fish: 15, // Fish Audio s2.1-pro / s2-pro, $15 per 1M UTF-8 bytes (s2.1-pro-free is $0)
};

export interface CostModel {
  per1MChars: number;
  note: string;
}

export function costFor(providerId: string): CostModel {
  const per1MChars = COST_PER_1M_CHARS[providerId] ?? 0;
  const per1MByBytes = COST_PER_1M_BYTES[providerId];
  if (per1MChars === 0 && per1MByBytes) {
    return {
      per1MChars: 0,
      note: `Billed per 1M UTF-8 bytes: est. $${per1MByBytes}/1M bytes at list price — verify current pricing.`,
    };
  }
  return {
    per1MChars,
    note:
      per1MChars === 0
        ? 'No cost (local/mock synthesis).'
        : `Est. $${per1MChars}/1M chars at list price — verify current pricing.`,
  };
}

export function estimateCostUsd(providerId: string, chars: number): number {
  const per1M = COST_PER_1M_CHARS[providerId] ?? 0;
  return (chars / 1_000_000) * per1M;
}

/** UTF-8 byte length without Buffer (works in Node 20+ and browsers). */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function estimateCostUsdForBytes(providerId: string, bytes: number): number {
  const per1M = COST_PER_1M_BYTES[providerId] ?? 0;
  return (bytes / 1_000_000) * per1M;
}
