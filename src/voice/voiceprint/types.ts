/**
 * Voiceprint data shapes shared by enrollment, persistence, isolation and the
 * WebUI status API. The stored print is Alkove Timbre's `VoiceprintJSON`
 * (embedding centers only — never raw audio).
 */

export type VoiceprintSource = 'raw' | 'focus';

export interface VoiceprintCenter {
  embedding: number[];
  id: number[];
  seconds: number;
}

export interface VoiceprintJson {
  alkove: 'voiceprint';
  model: string;
  source: VoiceprintSource;
  centers: VoiceprintCenter[];
  windows?: string;
}

export type VoiceprintVerifyLevel = 'lenient' | 'balanced' | 'strict';

export function isVoiceprintJson(value: unknown): value is VoiceprintJson {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (rec.alkove !== 'voiceprint') return false;
  if (typeof rec.model !== 'string' || rec.model.length === 0) return false;
  if (rec.source !== 'raw' && rec.source !== 'focus') return false;
  if (!Array.isArray(rec.centers) || rec.centers.length === 0) return false;
  return rec.centers.every((center) => {
    if (!center || typeof center !== 'object') return false;
    const c = center as Record<string, unknown>;
    const finiteNumbers = (arr: unknown): arr is number[] =>
      Array.isArray(arr) && arr.every((n) => typeof n === 'number' && Number.isFinite(n));
    return (
      finiteNumbers(c.embedding) &&
      c.embedding.length > 0 &&
      finiteNumbers(c.id) &&
      typeof c.seconds === 'number' &&
      Number.isFinite(c.seconds)
    );
  });
}

/** Persisted profile (metadata exposed by the API; `print` never leaves the gateway). */
export interface VoiceprintProfile {
  id: string;
  name: string;
  print: VoiceprintJson;
  model?: string;
  source?: string;
  seconds?: number;
  createdAt: number;
  updatedAt: number;
}

/** Public status payload (no embedding data). */
export interface VoiceprintStatus {
  supported: boolean;
  enrolled: boolean;
  profile?: {
    id: string;
    name: string;
    model?: string;
    source?: string;
    seconds?: number;
    createdAt: number;
    updatedAt: number;
  };
}
