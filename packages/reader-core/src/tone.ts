/**
 * Optional LLM-backed tone analyzer. Implements the same ToneAnalyzer
 * interface as the heuristic pass, so it can be swapped in without touching
 * the pipeline.
 *
 * Ethics/compliance: it sends sentence text to a third-party model, which may
 * violate site content signals (e.g. NovelPhoenix's `ai-train=no`). The
 * engine consults `needsUserOptInFor` and refuses by default on such sites;
 * a user may override explicitly in settings.
 *
 * Endpoint: OpenAI-compatible chat completions (LLM_TONE_ENDPOINT /
 * LLM_TONE_API_KEY / LLM_TONE_MODEL), e.g. a local Ollama server works too.
 */

import type { EmotionTag, Sentence, SiteContentSignals, ToneAnalyzer } from './types.js';
import { env } from './env.js';

const TAGS: EmotionTag[] = [
  'neutral', 'tense', 'sad', 'triumphant', 'joyful', 'angry', 'sarcastic', 'whisper', 'urgent',
];

export class LLMToneAnalyzer implements ToneAnalyzer {
  readonly id = 'llm';
  private endpoint: string | null;
  private apiKey: string | null;
  private model: string;

  constructor(opts: { endpoint?: string; apiKey?: string; model?: string } = {}) {
    this.endpoint =
      opts.endpoint ??
      env('LLM_TONE_ENDPOINT') ??
      (env('LLM_TONE_API_KEY') ? 'https://api.openai.com/v1/chat/completions' : null);
    this.apiKey = opts.apiKey ?? env('LLM_TONE_API_KEY');
    this.model = opts.model ?? env('LLM_TONE_MODEL') ?? 'gpt-4o-mini';
  }

  isConfigured(): boolean {
    return Boolean(this.endpoint);
  }

  /** Sending text off-device to an LLM requires user opt-in on sites that
   *  forbid AI training or restrict use. */
  needsUserOptInFor(signals: SiteContentSignals): boolean {
    return signals.aiTrain === false || signals.use === 'none';
  }

  async analyze(sentences: Sentence[]): Promise<(EmotionTag | null)[]> {
    if (!this.endpoint) throw new Error('LLM tone analyzer not configured');
    const chunkSize = 200;
    const results: (EmotionTag | null)[] = [];
    for (let i = 0; i < sentences.length; i += chunkSize) {
      const chunk = sentences.slice(i, i + chunkSize);
      results.push(...(await this.analyzeChunk(chunk)));
    }
    return results;
  }

  private async analyzeChunk(sentences: Sentence[]): Promise<(EmotionTag | null)[]> {
    const lines = sentences
      .map((s) => `${s.index}: ${JSON.stringify(s.text)}`)
      .join('\n');
    const prompt = `Tag each sentence below with exactly one emotion tag from [${TAGS.join(', ')}]. ` +
      `Return a JSON array of objects {"index": number, "tag": string}. Only JSON, no prose.\n\n${lines}`;

    const res = await fetch(this.endpoint!, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: 'system', content: 'You tag fiction sentences with emotional tone for TTS prosody.' },
          { role: 'user', content: prompt },
        ],
        temperature: 0,
        response_format: { type: 'json_object' },
      }),
    });
    if (!res.ok) throw new Error(`LLM tone error ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const content = json.choices?.[0]?.message?.content ?? '';
    const parsed = JSON.parse(content) as { index?: number; tag?: string }[];
    const byIndex = new Map(parsed.map((p) => [p.index, p.tag]));
    return sentences.map((s) => {
      const tag = byIndex.get(s.index);
      return tag && (TAGS as string[]).includes(tag) ? (tag as EmotionTag) : null;
    });
  }
}
