# Voice Reader

Voice Reader turns permitted Royal Road and Novel Phoenix chapters into expressive speech. The reader engine is UI-independent and can be embedded in another host app later.

## Run locally

From this directory:

```bash
npm install
npm run build
npm start
```

Open `http://127.0.0.1:8787`. Browser speech and the offline mock voice work without cloud credentials.

## Deploy to Render

This repository includes `render.yaml` for a one-service Render Blueprint. To deploy:

1. Push this `voice-reader` project to a GitHub/GitLab repository you control.
2. In Render, choose **New → Blueprint**, connect the repository, and select `render.yaml`.
3. Create the service. Render will build with `npm ci && npm run build`, start with `npm start`, and check `/api/health`.
4. In the service's **Environment** page, add your own provider credentials. Render keeps `sync: false` values private; never commit keys or paste them into source code.
5. Open the generated `https://...onrender.com` URL, open **Settings**, and use **Preview** and **Test** for every provider you configured.

The free Render plan is suitable for trying the app, but its filesystem is ephemeral: server-side accounts, server cache, and server positions can be lost on a restart or deploy. The app's browser-local chapter/audio cache and local position still work on the phone. For durable server data, use a paid Render persistent disk mounted at `/var/data` and set `VOICE_READER_DATA=/var/data`, or migrate account/cache storage to a managed database before relying on cross-device sync.

### Progress without an account or a paid disk

Reading position, voice assignments and imported PDF books are kept **in the browser** (localStorage for settings and positions, IndexedDB for the imported book and its chapters). They survive restarts and redeploys of a free service, need no login, and cost nothing. The home screen lists books imported on this device under **Saved on this device**; opening one restores the full chapter list and jumps back to the saved chapter and sentence. This is per-browser storage, not sync: another phone or browser, or clearing site data, starts fresh.

The home screen has four source modes: Royal Road, Novel Phoenix, Ranobes, and **Upload PDF**. Royal Road and Ranobes put a Cloudflare browser check in front of their pages. When Chrome or Edge is installed on the machine that runs the server, the server opens the blocked page once in a local browser window to clear a check that passes by itself. If the site shows an image test or asks you to prove you are human, the app stops and asks you to solve it in your own browser; it never solves tests for you. On Render there is no local browser, so add your own cookie and matching browser User-Agent under Settings → Site access for those sites. A site can also show a browser check to Render's network address for Novel Phoenix, so do the same for Novel Phoenix if it is blocked. PDF import is local-user initiated, accepts text PDFs up to 16 MB, skips cover/front matter/table-of-contents pages, detects the first substantial chapter, and begins at the first word after that heading. Scanned image-only PDFs need OCR before import; the app never tries to bypass DRM or access controls. Persistent disks are not available on Render's free web services.

### If Royal Road, Novel Phoenix or Ranobes shows a browser check or asks for a login

The app shows this tutorial automatically when that error appears. To add the values by hand:

1. Open the site in Chrome or Edge and go to the story or chapter page. Wait for any browser check to pass. If the page asks you to click an image or prove you are human, solve it yourself.
2. Press F12 to open the developer tools and click the **Network** tab.
3. Reload the page with F5. Click the first request in the list (the page itself).
4. Open **Headers** → **Request Headers**. Copy the whole value of `Cookie` and the whole value of `User-Agent`.
5. Open **Settings → Site access**. Paste the cookie into the site's cookie field and the User-Agent into the User-Agent field next to it. Use both from the same browser window.

The cookie expires after some time, and the check can come back. If loading fails again, repeat these steps and paste the new values. Never share your cookie with anyone.

Render supplies `PORT` automatically; the server listens on it and binds to `0.0.0.0`. No custom domain is needed—the generated Render URL already uses HTTPS. A custom domain can be added later.

### Mobile playback and background audio

For dependable screen-lock/background playback, choose a configured cloud provider in Settings and use the generated-audio path. It uses a real persistent HTML audio element, Media Session metadata/actions, cached audio, and limited recovery after phone-call/Bluetooth interruptions. The free Browser voice uses the platform Web Speech API; iOS/Android may suspend Web Speech when the tab is backgrounded, so no website can guarantee lock-screen continuation for that fallback. Add the deployed site to the phone home screen, start playback from a user tap, and allow media/audio permissions when prompted.

### Provider verification

`GET /api/voices` reports whether each provider is local, configured, or missing credentials. Settings' **Preview** plays generated audio, while **Test** makes a short live request and reports response time and byte count without exposing credentials.

- **Browser voice**: free, on-device fallback; no server key.
- **Mock tone**: deterministic offline WAV used for development/testing; not a natural AI voice.
- **Azure**: set `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION`.
- **Google Cloud TTS**: set `GOOGLE_TTS_KEY` with the Text-to-Speech API enabled.
- **ElevenLabs**: set `ELEVENLABS_API_KEY`; voice settings are applied server-side.
- **PlayHT**: set `PLAYHT_API_KEY` and `PLAYHT_USER_ID`. The integration uses PlayHT's documented `/api/v2/tts/stream` endpoint and current prebuilt voice manifest IDs; set `PLAYHT_VOICE_ENGINE` only to an engine enabled for your account.
- **Fish Audio**: set `FISH_AUDIO_API_KEY` (create keys at `https://fish.audio/app/api-keys/`). Synthesis posts to Fish Audio's documented `/v1/tts` endpoint, which sends the model as a `model` request header and returns raw MP3 bytes. Voices are Fish Audio model ids: a few public English narration voices ship built in, and `FISH_AUDIO_VOICES` adds your own as `modelId=Name` pairs separated by semicolons or newlines. `FISH_AUDIO_MODEL` selects the model (default `s2.1-pro`; `s2.1-pro-free` is the free tier). Fish Audio bills per million UTF-8 bytes of input text rather than per character, so its cost estimate is byte-based.

Cloud credentials are provider-specific and cannot be safely invented or supplied by the app. If a provider test fails, its Settings error includes the provider response category; use the provider dashboard to confirm quota, API access, region, and voice permissions.


## Optional TTS credentials

Copy `.env.example` to `.env` and fill in credentials from provider accounts you control. The server loads `.env` and `.env.local` automatically from this project directory, plus `server/.env` when started from `server/`. Real values stay server-side and must never be committed or pasted into chat.

- Azure: `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION`
- Google Cloud TTS: `GOOGLE_TTS_KEY`
- ElevenLabs: `ELEVENLABS_API_KEY`
- PlayHT: `PLAYHT_API_KEY` and `PLAYHT_USER_ID`
- Fish Audio: `FISH_AUDIO_API_KEY` (optional `FISH_AUDIO_MODEL`, `FISH_AUDIO_VOICES`)

Restart the server after changing credentials, then open Settings to confirm a provider shows `credentials set · test`. The app never invents or retrieves third-party keys, and cloud providers remain optional.


- Only public content, or content the user's own session cookie is already entitled to view, is fetched.
- Robots.txt, request throttling, and chapter caching are enabled.
- Paywalls, login requirements, missing chapters, blocked requests, and empty content are surfaced as structured errors.
- Site cookies are user-supplied, stored locally/server-side for that user, and are not logged or shared.
- Browser speech provides a no-key accessibility fallback; the offline mock voice is available for testing and voice previews.
- Chapter text is annotated for sentence type, dialogue, emphasis, emotion heuristics, SSML prosody, punctuation-aware pauses, and **adaptive reading**. Adaptive reading is enabled by default and gently slows long or emotionally heavy sentences while giving short lines a natural lift; its intensity can be changed in Settings.
- Voice menus are English-only (`en-US`, `en-GB`, and other `en-*` voices). Non-English browser/provider voices are filtered out before assignment or synthesis.
