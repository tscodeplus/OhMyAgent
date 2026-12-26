/**
 * Voice gateway composer (MyDocs/REALTIME_VOICE_DIALOGUE_PLAN.md §11.3 / §11.8).
 *
 * Builds the process-wide `VoiceService`. Construction is inert: no provider
 * connection, cache or listener is created here. `openCall()` reads the live
 * `voice:` config each time, so a hot reload (and a boot with no `voice:`
 * section) stays side-effect free until a call is actually opened.
 */

import type Database from 'better-sqlite3';
import type { AppConfig } from '../types.js';
import { loadConfig } from '../config.js';
import { VoiceService, type VoiceServiceLogger } from '../../voice/service.js';
import { voiceAudioHistory } from '../../voice/audio-history.js';
import { VoiceprintStore } from '../../voice/voiceprint/index.js';
import type { VoiceTurnRunner } from '../../voice/types.js';

export interface VoiceServicesInput {
  /** Boot config snapshot; read for diagnostics only — calls use `getConfig`. */
  config: AppConfig;
  logger: VoiceServiceLogger;
  /** Live config getter (`() => loadConfig()` in bootstrap). */
  getConfig?: () => AppConfig;
  /** Optional turn runner; the WebUI route wiring supplies it late. */
  turnRunner?: VoiceTurnRunner;
  /** Database carrying `voiceprint_profiles` (migration v49). */
  db?: Database.Database;
}

export interface VoiceServices {
  /** Inert until `openCall()`; absent never happens so `/api/voice/status` can answer. */
  voiceService: VoiceService;
  /** Owner voiceprint store (also exposed on VoiceService). */
  voiceprintStore?: VoiceprintStore;
}

export function createVoiceServices(input: VoiceServicesInput): VoiceServices {
  const getConfig = input.getConfig ?? (() => loadConfig());
  const voiceprintStore = input.db ? new VoiceprintStore(input.db) : undefined;
  const voiceService = new VoiceService({
    initialConfig: input.config,
    getConfig,
    logger: input.logger,
    audioHistory: voiceAudioHistory,
    ...(voiceprintStore ? { voiceprintStore } : {}),
    ...(input.turnRunner ? { turnRunner: input.turnRunner } : {}),
  });
  return { voiceService, ...(voiceprintStore ? { voiceprintStore } : {}) };
}
