import type { TTSProvider, VoiceSpec } from '../types.js';
import { env } from '../env.js';
import { AzureTTSProvider } from './azure.js';
import { ElevenLabsProvider } from './elevenlabs.js';
import { FishAudioProvider } from './fish.js';
import { GoogleTTSProvider } from './google.js';
import { MockTTSProvider } from './mock.js';
import { PlayHTProvider } from './playht.js';

export class TTSRegistry {
  private providers = new Map<string, TTSProvider>();

  register(provider: TTSProvider): this {
    this.providers.set(provider.id, provider);
    return this;
  }

  get(id: string): TTSProvider {
    const p = this.providers.get(id);
    if (!p) throw new Error(`Unknown TTS provider: ${id}`);
    return p;
  }

  has(id: string): boolean {
    return this.providers.has(id);
  }

  all(): TTSProvider[] {
    return [...this.providers.values()];
  }

  /** Providers usable right now (mock always; cloud when keys present). */
  available(): TTSProvider[] {
    return this.all().filter((p) => p.isAvailable());
  }

  /** Flattened voices for pickers, deduped by voice id. */
  allVoices(): VoiceSpec[] {
    const seen = new Set<string>();
    const out: VoiceSpec[] = [];
    for (const p of this.all()) {
      for (const v of p.listVoices()) {
        if (seen.has(`${p.id}:${v.id}`)) continue;
        seen.add(`${p.id}:${v.id}`);
        out.push(v);
      }
    }
    return out;
  }

  defaultVoice(): VoiceSpec {
    return { id: 'mock-tone', name: 'Mock tone (offline)', languageCode: 'en-US', providerId: 'mock' };
  }
}

export function createDefaultRegistry(): TTSRegistry {
  const registry = new TTSRegistry();
  registry.register(new MockTTSProvider());
  registry.register(new AzureTTSProvider());
  registry.register(new GoogleTTSProvider());
  registry.register(new ElevenLabsProvider());
  registry.register(new PlayHTProvider());
  registry.register(new FishAudioProvider());
  return registry;
}

/** True when any cloud provider has credentials configured. */
export function hasCloudCredentials(): boolean {
  return Boolean(
    env('AZURE_SPEECH_KEY') ||
      env('GOOGLE_TTS_KEY') ||
      env('ELEVENLABS_API_KEY') ||
      env('PLAYHT_API_KEY') ||
      env('FISH_AUDIO_API_KEY')
  );
}
