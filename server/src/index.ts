import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { VoiceReaderServer } from './server.js';

function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  for (const rawLine of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    let value = match[2]!.trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function loadLocalEnvironment(): void {
  const cwd = process.cwd();
  // Support both `npm start` from the project root and `npm run dev` from server/.
  for (const file of ['.env.local', '.env', '../.env.local', '../.env']) {
    loadEnvFile(resolve(cwd, file));
  }
}

loadLocalEnvironment();

export { VoiceReaderServer, ApiError } from './server.js';
export type { ServerOptions } from './server.js';

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const PORT = Number(process.env.VOICE_READER_PORT ?? (Number(process.env.PORT) > 0 ? process.env.PORT : 8787));
  const HOST = process.env.VOICE_READER_HOST ?? '0.0.0.0';
  const DATA_DIR = process.env.VOICE_READER_DATA ?? join(process.cwd(), 'data');

  const server = new VoiceReaderServer({
    dataDir: DATA_DIR,
    logger: (m) => console.log(m),
  });

  server.start(PORT, HOST);

  console.log(`  host:      ${HOST}`);
  console.log(`  data dir:  ${DATA_DIR}`);
  console.log('  accounts:  local (register via the web player)');
  console.log('  TTS:       browser voices work in the player; cloud providers activate with');
  console.log('             AZURE_SPEECH_KEY/REGION, GOOGLE_TTS_KEY, ELEVENLABS_API_KEY,');
  console.log('             PLAYHT_API_KEY, FISH_AUDIO_API_KEY');
}
