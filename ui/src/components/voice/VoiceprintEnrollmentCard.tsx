import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Mic, Square, Trash2, Upload } from 'lucide-react';
import Button from '../ui/Button';
import Spinner from '../ui/Spinner';
import { useToast } from '../ui/Toast';
import { apiRequest } from '../../utils/api';

interface VoiceprintStatus {
  supported?: boolean;
  enrolled?: boolean;
  profile?: {
    id: string;
    name: string;
    model?: string;
    source?: string;
    seconds?: number;
    createdAt?: number;
    updatedAt?: number;
  };
}

const RECORD_MS = 8000;
const WHISPER_TEXT_KEYS = new Set([
  'title',
  'hint',
  'statusEnrolled',
  'statusMissing',
  'startRecord',
  'recordingHint',
  'recordHint',
  'enrolledToast',
  'deletedToast',
]);

interface VoiceprintEnrollmentCardProps {
  kind?: 'normal' | 'whisper';
}

/** Encode an AudioBuffer as mono 16-bit PCM WAV at its original sample rate. */
function wavFromAudioBuffer(audio: AudioBuffer): ArrayBuffer {
  const channels = audio.numberOfChannels;
  const frames = audio.length;
  const sampleRate = audio.sampleRate;
  const mono = new Float32Array(frames);
  for (let ch = 0; ch < channels; ch++) {
    const data = audio.getChannelData(ch);
    for (let i = 0; i < frames; i++) mono[i] = (mono[i] ?? 0) + data[i]! / channels;
  }
  const dataBytes = frames * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < frames; i++) {
    const clamped = Math.max(-1, Math.min(1, mono[i]!));
    view.setInt16(44 + i * 2, Math.round(clamped < 0 ? clamped * 32768 : clamped * 32767), true);
  }
  return buffer;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function errorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string' && msg) return msg;
  }
  return String(err);
}

export default function VoiceprintEnrollmentCard({
  kind = 'normal',
}: VoiceprintEnrollmentCardProps) {
  const { t } = useTranslation('common');
  const { showToast } = useToast();
  const vt = (key: string): string =>
    t(
      `settings.voice.voiceprint.${
        kind === 'whisper' && WHISPER_TEXT_KEYS.has(key) ? 'whisper.' : ''
      }${key}`,
    );
  const kindQuery = kind === 'whisper' ? '?kind=whisper' : '';

  const [status, setStatus] = useState<VoiceprintStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);

  const cleanupRecording = (): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    recorderRef.current = null;
  };

  useEffect(() => {
    mountedRef.current = true;
    apiRequest<VoiceprintStatus>(`/api/voice/voiceprint${kindQuery}`)
      .then((data) => {
        if (!mountedRef.current) return;
        setStatus(data ?? {});
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return;
        setError(errorMessage(err));
        setLoading(false);
      });
    return () => {
      mountedRef.current = false;
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          /* already stopped */
        }
      }
      cleanupRecording();
    };
    // Mount-only per kind: the card fetches once and mutations update local state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const enrollAudio = async (audioBase64: string, format: 'wav' | 'pcm_s16le'): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const next = await apiRequest<VoiceprintStatus>('/api/voice/voiceprint/enroll', {
        method: 'POST',
        body: JSON.stringify({ audioBase64, format, kind }),
        timeoutMs: 60_000,
      });
      if (!mountedRef.current) return;
      setStatus(next ?? { supported: true, enrolled: true });
      showToast(vt('enrolledToast'), 'success');
    } catch (err) {
      const message = errorMessage(err);
      if (mountedRef.current) setError(message);
      showToast(message, 'error');
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const submitRecordedBlob = async (blob: Blob): Promise<void> => {
    let ctx: AudioContext | undefined;
    try {
      ctx = new AudioContext();
      const audio = await ctx.decodeAudioData(await blob.arrayBuffer());
      const wav = wavFromAudioBuffer(audio);
      await enrollAudio(arrayBufferToBase64(wav), 'wav');
    } catch (err) {
      const message = errorMessage(err);
      if (mountedRef.current) setError(message);
      showToast(vt('recordFailed'), 'error');
    } finally {
      if (ctx) await ctx.close().catch(() => undefined);
    }
  };

  const startRecording = async (): Promise<void> => {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError(vt('unsupported'));
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, noiseSuppression: false, autoGainControl: true },
      });
      if (!mountedRef.current) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      streamRef.current = stream;
      const chunks: BlobPart[] = [];
      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.onstop = () => {
        cleanupRecording();
        if (!mountedRef.current) return;
        setRecording(false);
        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        submitRecordedBlob(blob).catch(() => undefined);
      };
      recorder.start();
      setRecording(true);
      timerRef.current = window.setTimeout(() => {
        if (recorder.state !== 'inactive') recorder.stop();
      }, RECORD_MS);
    } catch (err) {
      cleanupRecording();
      if (mountedRef.current) setRecording(false);
      const message = errorMessage(err);
      if (mountedRef.current) setError(message);
      showToast(vt('recordFailed'), 'error');
    }
  };

  const stopRecording = (): void => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  };

  const handleFile = (file: File | undefined): void => {
    if (!file) return;
    if (!/\.wav$/i.test(file.name) && file.type !== 'audio/wav' && file.type !== 'audio/x-wav') {
      setError(vt('wavOnly'));
      return;
    }
    file
      .arrayBuffer()
      .then((buffer) => enrollAudio(arrayBufferToBase64(buffer), 'wav'))
      .catch((err: unknown) => {
        const message = errorMessage(err);
        setError(message);
        showToast(message, 'error');
      });
  };

  const deleteProfile = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const next = await apiRequest<VoiceprintStatus>(`/api/voice/voiceprint${kindQuery}`, {
        method: 'DELETE',
      });
      if (!mountedRef.current) return;
      setStatus(next ?? { supported: true, enrolled: false });
      showToast(vt('deletedToast'), 'success');
    } catch (err) {
      const message = errorMessage(err);
      if (mountedRef.current) setError(message);
      showToast(message, 'error');
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const hintCls = 'text-[11px] leading-relaxed text-neutral-400 dark:text-neutral-500';
  const enrolled = status?.enrolled === true;
  const supported = status?.supported !== false;

  return (
    <div className="rounded-md border border-neutral-200 dark:border-neutral-800 px-3 py-3 space-y-2.5">
      <div>
        <h4 className="text-[13px] font-medium text-neutral-800 dark:text-neutral-200">
          {vt('title')}
        </h4>
        <p className={`${hintCls} mt-0.5`}>{vt('hint')}</p>
      </div>

      {loading ? (
        <div className="flex justify-center py-2">
          <Spinner />
        </div>
      ) : (
        <>
          {!supported ? <p className={hintCls}>{vt('unsupported')}</p> : null}
          <p
            className={`text-xs ${
              enrolled
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-neutral-500 dark:text-neutral-400'
            }`}
          >
            {enrolled ? vt('statusEnrolled') : vt('statusMissing')}
          </p>
          {enrolled && status?.profile ? (
            <p className={hintCls}>
              {vt('profileMeta')}
              {typeof status.profile.seconds === 'number'
                ? ` · ${status.profile.seconds.toFixed(1)} s`
                : ''}
              {status.profile.updatedAt
                ? ` · ${new Date(status.profile.updatedAt).toLocaleString()}`
                : ''}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={recording ? 'danger' : 'secondary'}
              onClick={() => {
                if (recording) {
                  stopRecording();
                  return;
                }
                startRecording().catch(() => undefined);
              }}
              loading={busy}
              disabled={!supported || busy}
            >
              {recording ? <Square size={13} /> : <Mic size={13} />}
              {recording ? vt('stopRecord') : vt('startRecord')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => fileInputRef.current?.click()}
              disabled={!supported || busy || recording}
            >
              <Upload size={13} />
              {vt('uploadWav')}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".wav,audio/wav,audio/x-wav"
              className="hidden"
              onChange={(event) => {
                handleFile(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
            {enrolled ? (
              <Button
                type="button"
                size="sm"
                variant="danger"
                onClick={() => {
                  deleteProfile().catch(() => undefined);
                }}
                disabled={busy || recording}
              >
                <Trash2 size={13} />
                {vt('delete')}
              </Button>
            ) : null}
          </div>
          <p className={hintCls}>{recording ? vt('recordingHint') : vt('recordHint')}</p>
          {error ? (
            <p className="text-xs text-red-600 dark:text-red-400 break-words">{error}</p>
          ) : null}
        </>
      )}
    </div>
  );
}
