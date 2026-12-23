# Voice (skeleton)

There is no live voice chat yet. This folder keeps the seam for a future
**duplex** (speech-to-speech) model:

- `types.ts`: `VoiceTransport` (Discord voice I/O) and `DuplexVoiceModel` (the
  model). Zero dependencies, and not imported anywhere yet.

Voice *messages* (audio attachments) are unrelated and work today:
`src/audio/transcribe.ts` → whisper.cpp. `transcribePcm16kWhisperCpp()` in
`src/audio/whispercpp-transcribe.ts` is a raw-PCM entry point for a realtime
pipeline.

## To add live voice

1. Add deps: `npm i @discordjs/voice @discordjs/opus libsodium-wrappers`
   (+ `-D @types/libsodium-wrappers`).
2. Add `GatewayIntentBits.GuildVoiceStates` in `src/bot/client.ts`.
3. Implement `VoiceTransport` (join/leave, per-user Opus decode to 16 kHz mono
   PCM, playback) and a `DuplexVoiceModel` for the chosen provider.
4. Wire init/shutdown in `src/index.ts`, add `/join` and `/leave` in
   `src/bot/commands.ts`, and declare `voice.*` paths in `src/metrics/registry.ts`.
