// ============================================================================
// sherpa-voice-sidecar — persistent local HTTP sidecar for sherpa-onnx.
//
// Loads a VITS TTS model (MeloTTS zh_en) and a SenseVoice ASR model ONCE, then
// serves them over plain loopback/LAN HTTP so the OhMyAgent gateway does not
// pay process start + model load on every utterance. Designed to run under
// Termux runit (`sv`), mirroring the ohmyagent service.
//
// Build (on Termux, clang + the sherpa-onnx android-aarch64-termux-shared
// prebuilt; the same tree that provides libsherpa-onnx-c-api.so):
//
//   V1=$HOME/voice-bench/lib/sherpa-v1/sherpa-onnx-v1.13.8-android-aarch64-termux-shared
//   clang -O2 -Wno-deprecated-declarations -I"$V1/include" \
//     native/sherpa-voice/sherpa-voice-sidecar.c -o "$HOME/voice-bench/bin/sherpa-voice-sidecar" \
//     -L"$V1/lib" -lsherpa-onnx-c-api \
//     -Wl,-rpath,"$V1/lib" -Wl,-rpath-link,"$V1/lib" \
//     -Wl,-rpath-link,"$HOME/voice-bench/shim" -Wl,--allow-shlib-undefined
//
// Run under sv (see native/sherpa-voice/sherpa-voice.run):
//   SVDIR=$PREFIX/var/service sv up sherpa-voice
//
// Configuration (env, all optional):
//   SHERPA_PORT            listen port (default 8788)
//   SHERPA_BIND            bind address (default 0.0.0.0)
//   SHERPA_THREADS         default ONNX intra-op threads for both engines
//                          (default 4; 8 measured slower on SM8350 due to
//                          big.LITTLE scheduling)
//   SHERPA_TTS_THREADS     override threads for MeloTTS (default SHERPA_THREADS)
//   SHERPA_ASR_THREADS     override threads for SenseVoice (default SHERPA_THREADS)
//   SHERPA_STREAM_THREADS  override threads for the streaming ASR model
//                          (default SHERPA_ASR_THREADS)
//   SHERPA_HOME            base dir for models (default $HOME/voice-bench)
//   SHERPA_MELO_DIR        MeloTTS model dir (default $SHERPA_HOME/models-dl/
//                          melo/vits-melo-tts-zh_en); TTS disabled if absent
//   SHERPA_SENSEVOICE_DIR  SenseVoice dir (default $SHERPA_HOME/models/
//                          sense-voice); ASR disabled if absent
//   SHERPA_STREAM_DIR      streaming transducer model dir (default
//                          $SHERPA_HOME/models-dl/streaming/szh14m); the
//                          /stt/stream endpoint is disabled if absent
//   SHERPA_DIAR_SEGMENTATION_DIR  dir containing a pyannote speaker-segmentation
//                          model.onnx (e.g. sherpa-onnx-pyannote-segmentation-3-0);
//                          POST /diarize is disabled if either model is absent
//   SHERPA_DIAR_EMBEDDING  path to a speaker-embedding .onnx (e.g.
//                          3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx)
//   SHERPA_DIAR_THREADS    override threads for the diarization models
//                          (default SHERPA_THREADS)
//   SHERPA_DIAR_CLUSTERS   known speaker count; when unset/0 the clusterer uses
//                          SHERPA_DIAR_THRESHOLD (default 0.5)
//
// Endpoints (one request per connection, no TLS — trusted device/LAN only):
//   GET  /health
//        -> 200 JSON {"ok":true,"tts":1,"asr":1,"stream":1,"diarize":0,"tts_sr":44100,"tts_threads":4,"asr_threads":4,"stream_threads":4}
//
//   POST /diarize?sr=16000[&speakers=N]   (only when the SHERPA_DIAR_* models
//        body: raw mono PCM16LE at `sr` (default 16000),   are configured)
//              OR a complete WAV file.
//        -> 200 JSON {"segments":[{"start":s,"end":e,"speaker":k,"confidence":c},...]}
//           times in seconds, confidence in [-1,1] (-2 when unavailable).
//
//   POST /stt?sr=16000
//        body: raw mono PCM16LE at `sr` (default 16000), OR a complete WAV file
//              (RIFF...WAVE, sample rate read from the header and resampled).
//        -> 200 text/plain; charset=utf-8 transcript (SenseVoice).
//
//   POST /stt/stream?id=<utterance>&sr=16000[&eof=1|&drop=1]
//        body: raw mono PCM16LE delta since the previous call for this id
//              (empty allowed with eof=1). The sidecar keeps one streaming
//              recognizer state per id, feeds the delta and decodes as far as
//              the model is ready; eof=1 finalizes and releases the id.
//        -> 200 application/json {"text":"...","final":false}
//
//   POST /tts?sr=24000&sid=0&speed=1.0
//        body: UTF-8 text (one clause).
//        -> 200 audio/pcm, chunked transfer, mono PCM16LE at `sr` (the engine
//           native rate, e.g. 44100, is linearly resampled to `sr`). The
//           response is aborted early if the client closes the connection,
//           which is the barge-in/cancel path.
//
// Inference serialization: TTS, SenseVoice and the streaming recognizer each
// have their own mutex, so an ASR decode (barge-in final, partial) no longer
// waits behind a TTS clause, and TTS never waits behind ASR. Handles are still
// used serially within each engine: ONNX Runtime sessions are thread-safe for
// Run, but each engine's stream/tts handles are driven one at a time. A
// barge-in closes the TTS connection, the send callback notices EPIPE and
// stops generation, releasing the TTS mutex for the next clause.
// ============================================================================

#define _GNU_SOURCE
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
#include <dirent.h>
#include <pthread.h>
#include <signal.h>
#include <errno.h>
#include <strings.h>

#include <ctype.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "sherpa-onnx/c-api/c-api.h"

// ---------------------------------------------------------------------------
// Globals: loaded once before the accept loop and treated read-only after.
// ---------------------------------------------------------------------------
static const SherpaOnnxOfflineTts *g_tts = NULL;
static const SherpaOnnxOfflineRecognizer *g_asr = NULL;
static const SherpaOnnxOnlineRecognizer *g_stream = NULL;
static int g_tts_native_sr = 44100;
static int g_tts_threads = 4;
static int g_asr_threads = 4;
static int g_stream_threads = 4;
// Separate per-engine mutexes: an ASR decode must not wait behind a TTS clause
// and TTS must not wait behind ASR (measured: single mutex turned a ~100 ms
// final into ~2.6 s while a clause was synthesizing).
static pthread_mutex_t g_tts_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_asr_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_stream_mu = PTHREAD_MUTEX_INITIALIZER;

// Streaming recognizer sessions (one per utterance id), held under g_stream_mu.
#define MAX_STREAM_SESSIONS 8
#define STREAM_SESSION_TTL_MS 120000.0
typedef struct {
  char id[80];
  const SherpaOnnxOnlineStream *stream;
  double last_used_ms;
} StreamSession;
static StreamSession g_streams[MAX_STREAM_SESSIONS];

// Offline speaker diarization (optional: SHERPA_DIAR_SEGMENTATION_DIR +
// SHERPA_DIAR_EMBEDDING must both be set). Serves POST /diarize so the gateway
// can anchor its voiceprint-gate windows at speaker-change boundaries.
static const SherpaOnnxOfflineSpeakerDiarization *g_diar = NULL;
static int g_diar_threads = 4;
static int g_diar_clusters = 0;
static float g_diar_threshold = 0.5f;
static pthread_mutex_t g_diar_mu = PTHREAD_MUTEX_INITIALIZER;

#define MAX_BODY_BYTES (16 * 1024 * 1024)  // 16 MiB; generous for a VAD utterance
#define HDR_CAP (64 * 1024)

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1000.0 + ts.tv_nsec / 1e6;
}

static long peak_rss_mb(void) {
  FILE *f = fopen("/proc/self/status", "r");
  if (!f) return -1;
  char line[256];
  long vmrss = 0, vmhwm = 0;
  while (fgets(line, sizeof(line), f)) {
    if (strncmp(line, "VmRSS:", 6) == 0) sscanf(line + 6, "%ld", &vmrss);
    if (strncmp(line, "VmHWM:", 6) == 0) sscanf(line + 6, "%ld", &vmhwm);
  }
  fclose(f);
  long kb = vmhwm > 0 ? vmhwm : vmrss;
  return kb > 0 ? kb / 1024 : -1;
}

static int path_readable(const char *p) {
  struct stat st;
  return p && stat(p, &st) == 0 && S_ISREG(st.st_mode);
}

static int dir_readable(const char *p) {
  struct stat st;
  return p && stat(p, &st) == 0 && S_ISDIR(st.st_mode);
}

// Send every byte; MSG_NOSIGNAL plus the global SIGPIPE ignore means a closed
// peer returns -1/EPIPE instead of killing the process.
static int send_all(int fd, const void *buf, size_t len) {
  const char *p = (const char *)buf;
  size_t off = 0;
  while (off < len) {
    ssize_t n = send(fd, p + off, len - off, MSG_NOSIGNAL);
    if (n < 0) return -1;
    if (n == 0) return -1;
    off += (size_t)n;
  }
  return 0;
}

static int send_str(int fd, const char *s) {
  return send_all(fd, s, strlen(s));
}

static const char *qparam(const char *q, const char *key) {
  if (!q || !*q) return NULL;
  size_t kl = strlen(key);
  const char *p = q;
  while (p && *p) {
    if ((p == q || p[-1] == '&') && strncmp(p, key, kl) == 0 && p[kl] == '=') {
      return p + kl + 1;
    }
    const char *amp = strchr(p, '&');
    if (!amp) return NULL;
    p = amp + 1;
  }
  return NULL;
}

static int qint(const char *q, const char *key, int def) {
  const char *v = qparam(q, key);
  if (!v) return def;
  return atoi(v);
}

static double qfloat(const char *q, const char *key, double def) {
  const char *v = qparam(q, key);
  if (!v) return def;
  return atof(v);
}

// ---------------------------------------------------------------------------
// HTTP request (one per connection, Content-Length body, no keep-alive).
// ---------------------------------------------------------------------------
typedef struct {
  char method[12];
  char path[1024];
  char query[1024];
  char *body;
  int body_len;
} HttpRequest;

static int find_header_end(const char *buf, int len) {
  for (int i = 0; i + 3 < len; i++) {
    if (buf[i] == '\r' && buf[i + 1] == '\n' && buf[i + 2] == '\r' &&
        buf[i + 3] == '\n') {
      return i + 4;
    }
  }
  return -1;
}

static long parse_content_length(const char *h, int hlen) {
  const char *p = h;
  const char *end = h + hlen;
  while (p < end) {
    const char *le = memchr(p, '\n', (size_t)(end - p));
    if (!le) le = end;
    if (strncasecmp(p, "content-length:", 15) == 0) {
      const char *v = p + 15;
      while (v < le && (*v == ' ' || *v == '\t')) v++;
      return atol(v);
    }
    p = le + 1;
  }
  return -1;
}

// Returns 0 on success (req->body allocated, NUL-terminated), -1 on protocol
// error or oversized body. The caller always closes fd.
static int read_request(int fd, HttpRequest *req) {
  memset(req, 0, sizeof(*req));
  req->body = NULL;

  int cap = 8192;
  int len = 0;
  char *hbuf = (char *)malloc((size_t)cap);
  if (!hbuf) return -1;

  int he = -1;
  while (len < HDR_CAP) {
    if (len == cap) {
      int ncap = cap * 2;
      if (ncap > HDR_CAP) ncap = HDR_CAP;
      char *nb = (char *)realloc(hbuf, (size_t)ncap);
      if (!nb) { free(hbuf); return -1; }
      hbuf = nb;
      cap = ncap;
    }
    ssize_t n = recv(fd, hbuf + len, (size_t)(cap - len), 0);
    if (n <= 0) { free(hbuf); return -1; }
    len += (int)n;
    he = find_header_end(hbuf, len);
    if (he >= 0) break;
  }
  if (he < 0) { free(hbuf); return -1; }

  // Request line: METHOD TARGET HTTP/1.1
  char target[2048];
  req->method[0] = '\0';
  target[0] = '\0';
  sscanf(hbuf, "%11s %2047s", req->method, target);
  char *qmark = strchr(target, '?');
  if (qmark) {
    *qmark = '\0';
    snprintf(req->query, sizeof(req->query), "%s", qmark + 1);
  }
  snprintf(req->path, sizeof(req->path), "%s", target);

  long clen = parse_content_length(hbuf, he);
  if (clen < 0) clen = 0;
  if (clen > MAX_BODY_BYTES) {
    free(hbuf);
    send_str(fd,
             "HTTP/1.1 413 Payload Too Large\r\nContent-Length: 0\r\n"
             "Connection: close\r\n\r\n");
    return -1;
  }

  req->body = (char *)malloc((size_t)clen + 1);
  if (!req->body) { free(hbuf); return -1; }
  int have = len - he;
  if (have > clen) have = (int)clen;
  if (have > 0) memcpy(req->body, hbuf + he, (size_t)have);
  req->body_len = have;

  while (req->body_len < clen) {
    ssize_t n = recv(fd, req->body + req->body_len,
                     (size_t)(clen - req->body_len), 0);
    if (n <= 0) { free(hbuf); free(req->body); req->body = NULL; return -1; }
    req->body_len += (int)n;
  }
  req->body[clen] = '\0';

  free(hbuf);
  return 0;
}

static void send_text(int fd, int status, const char *status_text,
                      const char *content_type, const char *body) {
  size_t blen = body ? strlen(body) : 0;
  char hdr[512];
  int hlen = snprintf(
      hdr, sizeof(hdr),
      "HTTP/1.1 %d %s\r\nContent-Type: %s\r\nContent-Length: %zu\r\n"
      "Connection: close\r\nAccess-Control-Allow-Origin: *\r\n\r\n",
      status, status_text, content_type, blen);
  if (send_all(fd, hdr, (size_t)hlen) == 0 && blen > 0) {
    send_all(fd, body, blen);
  }
}

// ---------------------------------------------------------------------------
// TTS: float -> int16 LE + HTTP chunked framing.
// ---------------------------------------------------------------------------
static int send_pcm_chunk(int fd, const float *samples, int n) {
  if (n <= 0) return 0;
  int16_t *pcm = (int16_t *)malloc((size_t)n * sizeof(int16_t));
  if (!pcm) return -1;
  for (int i = 0; i < n; i++) {
    float v = samples[i];
    if (v > 1.0f) v = 1.0f;
    if (v < -1.0f) v = -1.0f;
    pcm[i] = (int16_t)(v * 32767.0f);  // aarch64 Android is little-endian
  }
  char line[64];
  int ll = snprintf(line, sizeof(line), "%zx\r\n", (size_t)n * sizeof(int16_t));
  int rc = 0;
  if (send_all(fd, line, (size_t)ll) != 0 ||
      send_all(fd, pcm, (size_t)n * sizeof(int16_t)) != 0 ||
      send_all(fd, "\r\n", 2) != 0) {
    rc = -1;
  }
  free(pcm);
  return rc;
}

typedef struct {
  int fd;
  int aborted;
  const SherpaOnnxLinearResampler *rs;
} TtsCtx;

static int32_t tts_audio_cb(const float *samples, int32_t n, void *arg) {
  TtsCtx *ctx = (TtsCtx *)arg;
  if (ctx->aborted) return 0;  // ask sherpa to stop early (barge-in)

  const SherpaOnnxResampleOut *out =
      SherpaOnnxLinearResamplerResample(ctx->rs, samples, n, 0);
  int rc = 1;  // continue
  if (out) {
    if (out->n > 0 && send_pcm_chunk(ctx->fd, out->samples, out->n) != 0) {
      ctx->aborted = 1;
      rc = 0;  // peer gone: abort generation
    }
    SherpaOnnxLinearResamplerResampleFree(out);
  }
  return rc;
}

static void handle_tts(int fd, const HttpRequest *req) {
  if (!g_tts) {
    send_text(fd, 503, "Service Unavailable", "text/plain; charset=utf-8",
              "tts engine not loaded");
    return;
  }
  const char *text = req->body ? req->body : "";
  while (*text && isspace((unsigned char)*text)) text++;
  if (strlen(text) == 0) {
    send_text(fd, 400, "Bad Request", "text/plain; charset=utf-8",
              "empty text body");
    return;
  }

  int target_sr = qint(req->query, "sr", 24000);
  if (target_sr < 8000) target_sr = 8000;
  if (target_sr > 48000) target_sr = 48000;
  int sid = qint(req->query, "sid", 0);
  double speed = qfloat(req->query, "speed", 1.0);
  if (speed < 0.5) speed = 0.5;
  if (speed > 2.0) speed = 2.0;

  const SherpaOnnxLinearResampler *rs =
      SherpaOnnxCreateLinearResampler(g_tts_native_sr, target_sr, 0.0f, 0);
  if (!rs) {
    send_text(fd, 500, "Internal Server Error", "text/plain; charset=utf-8",
              "failed to create resampler");
    return;
  }

  char hdr[512];
  int hlen = snprintf(
      hdr, sizeof(hdr),
      "HTTP/1.1 200 OK\r\nContent-Type: audio/pcm; charset=utf-8\r\n"
      "X-Sample-Rate: %d\r\nTransfer-Encoding: chunked\r\n"
      "Connection: close\r\nAccess-Control-Allow-Origin: *\r\n\r\n",
      target_sr);
  if (send_all(fd, hdr, (size_t)hlen) != 0) {
    SherpaOnnxDestroyLinearResampler(rs);
    return;
  }

  TtsCtx ctx;
  ctx.fd = fd;
  ctx.aborted = 0;
  ctx.rs = rs;

  pthread_mutex_lock(&g_tts_mu);
  const SherpaOnnxGeneratedAudio *audio =
      SherpaOnnxOfflineTtsGenerateWithCallbackWithArg(
          g_tts, text, sid, (float)speed, tts_audio_cb, &ctx);

  if (!ctx.aborted) {
    // Drain the resampler's buffered tail.
    const SherpaOnnxResampleOut *tail =
        SherpaOnnxLinearResamplerResample(rs, NULL, 0, 1);
    if (tail) {
      if (tail->n > 0) send_pcm_chunk(fd, tail->samples, tail->n);
      SherpaOnnxLinearResamplerResampleFree(tail);
    }
    send_str(fd, "0\r\n\r\n");  // chunked terminator
  }
  pthread_mutex_unlock(&g_tts_mu);

  if (audio) SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio);
  SherpaOnnxDestroyLinearResampler(rs);
}

// ---------------------------------------------------------------------------
// ASR: raw PCM16 or WAV -> SenseVoice transcript.
// ---------------------------------------------------------------------------
static void handle_stt(int fd, const HttpRequest *req) {
  if (!g_asr) {
    send_text(fd, 503, "Service Unavailable", "text/plain; charset=utf-8",
              "asr engine not loaded");
    return;
  }
  const char *body = req->body;
  int len = req->body_len;
  if (!body || len < 2) {
    send_text(fd, 400, "Bad Request", "text/plain; charset=utf-8",
              "missing audio body (raw PCM16LE mono or WAV)");
    return;
  }

  int is_wav = (len >= 12 && memcmp(body, "RIFF", 4) == 0 &&
                memcmp(body + 8, "WAVE", 4) == 0);

  const float *samples = NULL;
  int n_samples = 0;
  int sr = 16000;
  SherpaOnnxWave *wave = NULL;
  float *pcm = NULL;

  if (is_wav) {
    wave = (SherpaOnnxWave *)SherpaOnnxReadWaveFromBinaryData(body, len);
    if (!wave || wave->num_samples <= 0) {
      if (wave) SherpaOnnxFreeWave(wave);
      send_text(fd, 400, "Bad Request", "text/plain; charset=utf-8",
                "could not decode WAV body");
      return;
    }
    samples = wave->samples;
    n_samples = wave->num_samples;
    sr = wave->sample_rate;
  } else {
    sr = qint(req->query, "sr", 16000);
    if (sr <= 0) sr = 16000;
    n_samples = len / 2;
    pcm = (float *)malloc((size_t)n_samples * sizeof(float));
    if (!pcm) {
      send_text(fd, 500, "Internal Server Error", "text/plain; charset=utf-8",
                "out of memory");
      return;
    }
    for (int i = 0; i < n_samples; i++) {
      unsigned char lo = (unsigned char)body[2 * i];
      unsigned char hi = (unsigned char)body[2 * i + 1];
      int16_t v = (int16_t)((uint16_t)lo | ((uint16_t)hi << 8));
      pcm[i] = (float)v / 32768.0f;
    }
    samples = pcm;
  }

  char *text = strdup("");
  pthread_mutex_lock(&g_asr_mu);
  const SherpaOnnxOfflineStream *stream =
      SherpaOnnxCreateOfflineStream(g_asr);
  if (stream) {
    SherpaOnnxAcceptWaveformOffline(stream, sr, samples, n_samples);
    SherpaOnnxDecodeOfflineStream(g_asr, stream);
    const SherpaOnnxOfflineRecognizerResult *r =
        SherpaOnnxGetOfflineStreamResult(stream);
    if (r && r->text) {
      free(text);
      text = strdup(r->text);
    }
    SherpaOnnxDestroyOfflineRecognizerResult(r);
    SherpaOnnxDestroyOfflineStream(stream);
  }
  pthread_mutex_unlock(&g_asr_mu);

  if (wave) SherpaOnnxFreeWave(wave);
  free(pcm);

  if (!stream) {
    free(text);
    send_text(fd, 500, "Internal Server Error", "text/plain; charset=utf-8",
              "recognizer stream failed");
    return;
  }

  send_text(fd, 200, "OK", "text/plain; charset=utf-8", text ? text : "");
  free(text);
}

// ---------------------------------------------------------------------------
// Speaker diarization: raw PCM16 or WAV -> speaker-change segments.
// ---------------------------------------------------------------------------
static int load_diar(const char *seg_dir, const char *embedding_model, int threads) {
  char seg_model[1200];
  snprintf(seg_model, sizeof(seg_model), "%s/model.onnx", seg_dir);

  SherpaOnnxOfflineSpeakerDiarizationConfig cfg;
  memset(&cfg, 0, sizeof(cfg));
  cfg.segmentation.pyannote.model = seg_model;
  cfg.segmentation.num_threads = threads;
  cfg.segmentation.debug = 0;
  cfg.segmentation.provider = "cpu";
  cfg.embedding.model = embedding_model;
  cfg.embedding.num_threads = threads;
  cfg.embedding.debug = 0;
  cfg.embedding.provider = "cpu";
  cfg.clustering.num_clusters = g_diar_clusters;
  cfg.clustering.threshold = g_diar_threshold;
  cfg.clustering.compute_confidence = 1;
  cfg.min_duration_on = 0.30f;
  cfg.min_duration_off = 0.40f;

  double t0 = now_ms();
  g_diar = SherpaOnnxCreateOfflineSpeakerDiarization(&cfg);
  if (!g_diar) {
    fprintf(stderr, "[diarize] SherpaOnnxCreateOfflineSpeakerDiarization failed "
                    "(segmentation=%s embedding=%s)\n",
            seg_model, embedding_model);
    return -1;
  }
  printf("[diarize] diarization loaded in %.0f ms (threads=%d clusters=%d threshold=%.2f sr=%d)\n",
         now_ms() - t0, threads, g_diar_clusters, g_diar_threshold,
         SherpaOnnxOfflineSpeakerDiarizationGetSampleRate(g_diar));
  return 0;
}

static void handle_diar(int fd, const HttpRequest *req) {
  if (!g_diar) {
    send_text(fd, 503, "Service Unavailable", "text/plain; charset=utf-8",
              "diarize engine not loaded (set SHERPA_DIAR_SEGMENTATION_DIR and "
              "SHERPA_DIAR_EMBEDDING)");
    return;
  }
  const char *body = req->body;
  int len = req->body_len;
  if (!body || len < 2) {
    send_text(fd, 400, "Bad Request", "text/plain; charset=utf-8",
              "missing audio body (raw PCM16LE mono or WAV)");
    return;
  }

  int is_wav = (len >= 12 && memcmp(body, "RIFF", 4) == 0 &&
                memcmp(body + 8, "WAVE", 4) == 0);

  const float *samples = NULL;
  int n_samples = 0;
  int sr = 16000;
  SherpaOnnxWave *wave = NULL;
  float *pcm = NULL;

  if (is_wav) {
    wave = (SherpaOnnxWave *)SherpaOnnxReadWaveFromBinaryData(body, len);
    if (!wave || wave->num_samples <= 0) {
      if (wave) SherpaOnnxFreeWave(wave);
      send_text(fd, 400, "Bad Request", "text/plain; charset=utf-8",
                "could not decode WAV body");
      return;
    }
    samples = wave->samples;
    n_samples = wave->num_samples;
    sr = wave->sample_rate;
  } else {
    sr = qint(req->query, "sr", 16000);
    if (sr <= 0) sr = 16000;
    n_samples = len / 2;
    pcm = (float *)malloc((size_t)n_samples * sizeof(float));
    if (!pcm) {
      send_text(fd, 500, "Internal Server Error", "text/plain; charset=utf-8",
                "out of memory");
      return;
    }
    for (int i = 0; i < n_samples; i++) {
      unsigned char lo = (unsigned char)body[2 * i];
      unsigned char hi = (unsigned char)body[2 * i + 1];
      int16_t v = (int16_t)((uint16_t)lo | ((uint16_t)hi << 8));
      pcm[i] = (float)v / 32768.0f;
    }
    samples = pcm;
  }

  // Optional per-request speaker count override (?speakers=N), applied under
  // the diarization mutex right before the process call.
  int req_speakers = qint(req->query, "speakers", 0);

  int diar_sr = SherpaOnnxOfflineSpeakerDiarizationGetSampleRate(g_diar);
  float *resampled = NULL;
  if (diar_sr > 0 && sr != diar_sr && n_samples > 0) {
    const SherpaOnnxLinearResampler *rs =
        SherpaOnnxCreateLinearResampler(sr, diar_sr, 0.0f, 0);
    if (rs) {
      const SherpaOnnxResampleOut *out =
          SherpaOnnxLinearResamplerResample(rs, samples, n_samples, 1);
      if (out && out->n > 0) {
        resampled = (float *)malloc((size_t)out->n * sizeof(float));
        if (resampled) {
          memcpy(resampled, out->samples, (size_t)out->n * sizeof(float));
          samples = resampled;
          n_samples = out->n;
          sr = diar_sr;
        }
        SherpaOnnxLinearResamplerResampleFree(out);
      }
      SherpaOnnxDestroyLinearResampler(rs);
    }
  }

  pthread_mutex_lock(&g_diar_mu);
  if (req_speakers > 0 && req_speakers != g_diar_clusters) {
    SherpaOnnxOfflineSpeakerDiarizationConfig cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.clustering.num_clusters = req_speakers;
    cfg.clustering.threshold = g_diar_threshold;
    SherpaOnnxOfflineSpeakerDiarizationSetConfig(g_diar, &cfg);
  }
  const SherpaOnnxOfflineSpeakerDiarizationResult *result =
      SherpaOnnxOfflineSpeakerDiarizationProcess(g_diar, samples, n_samples);
  pthread_mutex_unlock(&g_diar_mu);

  free(resampled);
  if (wave) SherpaOnnxFreeWave(wave);
  free(pcm);

  if (!result) {
    send_text(fd, 500, "Internal Server Error", "text/plain; charset=utf-8",
              "diarization failed");
    return;
  }

  const SherpaOnnxOfflineSpeakerDiarizationSegment *segs =
      SherpaOnnxOfflineSpeakerDiarizationResultSortByStartTime(result);
  int n_seg = SherpaOnnxOfflineSpeakerDiarizationResultGetNumSegments(result);
  if (!segs) n_seg = 0;

  size_t cap = 128 + (size_t)(n_seg > 0 ? n_seg : 0) * 96;
  char *out = (char *)malloc(cap);
  if (!out) {
    SherpaOnnxOfflineSpeakerDiarizationDestroySegment(segs);
    SherpaOnnxOfflineSpeakerDiarizationDestroyResult(result);
    send_text(fd, 500, "Internal Server Error", "text/plain; charset=utf-8",
              "out of memory");
    return;
  }
  size_t o = 0;
  o += (size_t)snprintf(out + o, cap - o, "{\"segments\":[");
  for (int i = 0; i < n_seg; i++) {
    const SherpaOnnxOfflineSpeakerDiarizationSegment *s = &segs[i];
    o += (size_t)snprintf(out + o, cap - o,
                          "%s{\"start\":%.3f,\"end\":%.3f,\"speaker\":%d,"
                          "\"confidence\":%.3f}",
                          i > 0 ? "," : "", s->start, s->end, s->speaker,
                          s->confidence);
  }
  snprintf(out + o, cap - o, "]}");

  SherpaOnnxOfflineSpeakerDiarizationDestroySegment(segs);
  SherpaOnnxOfflineSpeakerDiarizationDestroyResult(result);
  send_text(fd, 200, "OK", "application/json; charset=utf-8", out);
  free(out);
}

// ---------------------------------------------------------------------------
// Streaming ASR: incremental online recognizer sessions keyed by utterance id.
// ---------------------------------------------------------------------------

static void json_escape(const char *in, char *out, size_t out_cap) {
  size_t o = 0;
  const unsigned char *p = (const unsigned char *)(in ? in : "");
  for (; *p && o + 8 < out_cap; p++) {
    unsigned char c = *p;
    if (c == '"' || c == '\\') {
      out[o++] = '\\';
      out[o++] = (char)c;
    } else if (c == '\n') {
      out[o++] = '\\';
      out[o++] = 'n';
    } else if (c == '\r') {
      out[o++] = '\\';
      out[o++] = 'r';
    } else if (c == '\t') {
      out[o++] = '\\';
      out[o++] = 't';
    } else if (c < 0x20) {
      o += (size_t)snprintf(out + o, out_cap - o, "\\u%04x", c);
    } else {
      out[o++] = (char)c;
    }
  }
  out[o] = '\0';
}

// All g_streams helpers must be called with g_stream_mu held.
static StreamSession *stream_find_locked(const char *id) {
  for (int i = 0; i < MAX_STREAM_SESSIONS; i++) {
    if (g_streams[i].stream && strcmp(g_streams[i].id, id) == 0) return &g_streams[i];
  }
  return NULL;
}

static void stream_remove_locked(StreamSession *sess) {
  if (sess->stream) SherpaOnnxDestroyOnlineStream(sess->stream);
  sess->stream = NULL;
  sess->id[0] = '\0';
  sess->last_used_ms = 0;
}

// Find the session for `id` or claim a free/LRU slot and create its stream.
// Expired sessions (no request for STREAM_SESSION_TTL_MS) are released first,
// so a cancelled utterance whose drop request never arrived does not leak.
static StreamSession *stream_acquire_locked(const char *id) {
  double now = now_ms();
  for (int i = 0; i < MAX_STREAM_SESSIONS; i++) {
    if (g_streams[i].stream && now - g_streams[i].last_used_ms > STREAM_SESSION_TTL_MS) {
      stream_remove_locked(&g_streams[i]);
    }
  }
  StreamSession *found = stream_find_locked(id);
  if (found) {
    found->last_used_ms = now;
    return found;
  }
  StreamSession *slot = NULL;
  for (int i = 0; i < MAX_STREAM_SESSIONS; i++) {
    if (!g_streams[i].stream) {
      slot = &g_streams[i];
      break;
    }
    if (!slot || g_streams[i].last_used_ms < slot->last_used_ms) slot = &g_streams[i];
  }
  if (!slot) return NULL;
  if (slot->stream) stream_remove_locked(slot);
  const SherpaOnnxOnlineStream *st = SherpaOnnxCreateOnlineStream(g_stream);
  if (!st) return NULL;
  snprintf(slot->id, sizeof(slot->id), "%.79s", id);
  slot->stream = st;
  slot->last_used_ms = now;
  return slot;
}

static void stream_drain_locked(const SherpaOnnxOnlineStream *st) {
  while (SherpaOnnxIsOnlineStreamReady(g_stream, st)) {
    SherpaOnnxDecodeOnlineStream(g_stream, st);
  }
}

static void send_stream_json(int fd, const char *text, int final, int dropped) {
  char esc[8192];
  json_escape(text, esc, sizeof(esc));
  char body[8600];
  snprintf(body, sizeof(body), "{\"text\":\"%s\",\"final\":%s%s}", esc,
           final ? "true" : "false", dropped ? ",\"dropped\":true" : "");
  send_text(fd, 200, "OK", "application/json; charset=utf-8", body);
}

static void handle_stt_stream(int fd, const HttpRequest *req) {
  if (!g_stream) {
    send_text(fd, 503, "Service Unavailable", "text/plain; charset=utf-8",
              "streaming ASR model not loaded");
    return;
  }
  const char *id_q = qparam(req->query, "id");
  if (!id_q || !*id_q) {
    send_text(fd, 400, "Bad Request", "text/plain; charset=utf-8", "missing id");
    return;
  }
  // qparam returns a pointer into the query string up to its end; cut at '&'.
  char id[80];
  {
    const char *amp = strchr(id_q, '&');
    size_t id_len = amp ? (size_t)(amp - id_q) : strlen(id_q);
    if (id_len >= sizeof(id)) id_len = sizeof(id) - 1;
    memcpy(id, id_q, id_len);
    id[id_len] = '\0';
  }
  int sr = qint(req->query, "sr", 16000);
  if (sr <= 0) sr = 16000;
  int eof = qint(req->query, "eof", 0);
  int drop = qint(req->query, "drop", 0);

  if (drop) {
    pthread_mutex_lock(&g_stream_mu);
    StreamSession *dead = stream_find_locked(id);
    if (dead) stream_remove_locked(dead);
    pthread_mutex_unlock(&g_stream_mu);
    send_stream_json(fd, "", 1, 1);
    return;
  }

  int n_samples = req->body_len / 2;
  float *pcm = NULL;
  if (n_samples > 0) {
    pcm = (float *)malloc((size_t)n_samples * sizeof(float));
    if (!pcm) {
      send_text(fd, 500, "Internal Server Error", "text/plain; charset=utf-8", "out of memory");
      return;
    }
    for (int i = 0; i < n_samples; i++) {
      unsigned char lo = (unsigned char)req->body[2 * i];
      unsigned char hi = (unsigned char)req->body[2 * i + 1];
      int16_t v = (int16_t)((uint16_t)lo | ((uint16_t)hi << 8));
      pcm[i] = (float)v / 32768.0f;
    }
  }

  char *text = strdup("");
  int failed = 0;
  pthread_mutex_lock(&g_stream_mu);
  StreamSession *sess = stream_acquire_locked(id);
  if (!sess) {
    failed = 1;
  } else {
    const SherpaOnnxOnlineStream *st = sess->stream;
    if (pcm && n_samples > 0) SherpaOnnxOnlineStreamAcceptWaveform(st, sr, pcm, n_samples);
    stream_drain_locked(st);
    // Snapshot the text before InputFinished: sherpa-onnx 1.13.8 returns an
    // empty result from GetOnlineStreamResult once the stream is finished, so
    // take the pre-finish text and only override it when the post-finish
    // result is non-empty.
    {
      const SherpaOnnxOnlineRecognizerResult *pre =
          SherpaOnnxGetOnlineStreamResult(g_stream, st);
      if (pre && pre->text) {
        free(text);
        text = strdup(pre->text);
      }
      if (pre) SherpaOnnxDestroyOnlineRecognizerResult(pre);
    }
    if (eof) {
      SherpaOnnxOnlineStreamInputFinished(st);
      stream_drain_locked(st);
      const SherpaOnnxOnlineRecognizerResult *post =
          SherpaOnnxGetOnlineStreamResult(g_stream, st);
      if (post && post->text && post->text[0]) {
        free(text);
        text = strdup(post->text);
      }
      if (post) SherpaOnnxDestroyOnlineRecognizerResult(post);
    }
    if (eof) {
      stream_remove_locked(sess);
    } else {
      sess->last_used_ms = now_ms();
    }
  }
  pthread_mutex_unlock(&g_stream_mu);
  free(pcm);

  if (failed) {
    free(text);
    send_text(fd, 503, "Service Unavailable", "text/plain; charset=utf-8", "no stream slot");
    return;
  }
  send_stream_json(fd, text, eof, 0);
  free(text);
}

static void handle_health(int fd) {
  char body[400];
  int n = snprintf(body, sizeof(body),
                   "{\"ok\":true,\"tts\":%s,\"asr\":%s,\"stream\":%s,\"diarize\":%s,\"tts_sr\":%d,"
                   "\"tts_threads\":%d,\"asr_threads\":%d,\"stream_threads\":%d}",
                   g_tts ? "true" : "false", g_asr ? "true" : "false",
                   g_stream ? "true" : "false", g_diar ? "true" : "false",
                   g_tts_native_sr, g_tts_threads,
                   g_asr_threads, g_stream_threads);
  char hdr[512];
  int hlen = snprintf(
      hdr, sizeof(hdr),
      "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\n"
      "Content-Length: %d\r\nConnection: close\r\n"
      "Access-Control-Allow-Origin: *\r\n\r\n",
      n);
  if (send_all(fd, hdr, (size_t)hlen) == 0) send_all(fd, body, (size_t)n);
}

// ---------------------------------------------------------------------------
// Connection thread + server loop.
// ---------------------------------------------------------------------------
static void *conn_thread(void *arg) {
  int fd = (int)(intptr_t)arg;
  HttpRequest req;
  if (read_request(fd, &req) == 0) {
    if (strcmp(req.method, "GET") == 0 &&
        (strcmp(req.path, "/health") == 0 || strcmp(req.path, "/") == 0)) {
      handle_health(fd);
    } else if (strcmp(req.method, "POST") == 0 &&
               strcmp(req.path, "/stt") == 0) {
      handle_stt(fd, &req);
    } else if (strcmp(req.method, "POST") == 0 &&
               strcmp(req.path, "/stt/stream") == 0) {
      handle_stt_stream(fd, &req);
    } else if (strcmp(req.method, "POST") == 0 &&
               strcmp(req.path, "/tts") == 0) {
      handle_tts(fd, &req);
    } else if (strcmp(req.method, "POST") == 0 &&
               strcmp(req.path, "/diarize") == 0) {
      handle_diar(fd, &req);
    } else {
      send_text(fd, 404, "Not Found", "text/plain; charset=utf-8",
                "sherpa-voice-sidecar: use GET /health, POST /stt, POST /stt/stream, "
                "POST /tts, POST /diarize");
    }
    free(req.body);
  }
  close(fd);
  return NULL;
}

static int load_tts(const char *melo_dir, int threads) {
  char model[1200], lex[1200], tok[1200], dict[1200], fsts[2400];
  snprintf(model, sizeof(model), "%s/model.onnx", melo_dir);
  if (!path_readable(model)) {
    fprintf(stderr, "[tts] model not found at %s — TTS disabled\n", model);
    return -1;
  }
  snprintf(lex, sizeof(lex), "%s/lexicon.txt", melo_dir);
  snprintf(tok, sizeof(tok), "%s/tokens.txt", melo_dir);
  snprintf(dict, sizeof(dict), "%s/dict", melo_dir);
  snprintf(fsts, sizeof(fsts),
           "%s/number.fst,%s/date.fst,%s/phone.fst,%s/new_heteronym.fst",
           melo_dir, melo_dir, melo_dir, melo_dir);

  SherpaOnnxOfflineTtsConfig cfg;
  memset(&cfg, 0, sizeof(cfg));
  cfg.model.vits.model = model;
  cfg.model.vits.lexicon = lex;
  cfg.model.vits.tokens = tok;
  cfg.model.vits.dict_dir = dict;
  cfg.model.vits.data_dir = NULL;
  cfg.model.vits.noise_scale = 0.667f;
  cfg.model.vits.noise_scale_w = 0.8f;
  cfg.model.vits.length_scale = 1.0f;
  cfg.model.num_threads = threads;
  cfg.model.debug = 0;
  cfg.model.provider = "cpu";
  cfg.rule_fsts = fsts;
  cfg.max_num_sentences = 1;
  cfg.silence_scale = 0.2f;

  double t0 = now_ms();
  g_tts = SherpaOnnxCreateOfflineTts(&cfg);
  if (!g_tts) {
    fprintf(stderr, "[tts] SherpaOnnxCreateOfflineTts failed for %s\n",
            melo_dir);
    return -1;
  }
  g_tts_native_sr = SherpaOnnxOfflineTtsSampleRate(g_tts);
  printf("[tts] MeloTTS loaded from %s in %.0f ms (sr=%d, speakers=%d, "
         "rss=%ldMB)\n",
         melo_dir, now_ms() - t0, g_tts_native_sr,
         SherpaOnnxOfflineTtsNumSpeakers(g_tts), peak_rss_mb());
  return 0;
}

static int load_asr(const char *sv_dir, int threads) {
  char model[1200], tok[1200];
  snprintf(model, sizeof(model), "%s/model.int8.onnx", sv_dir);
  if (!path_readable(model)) {
    fprintf(stderr, "[asr] model not found at %s — ASR disabled\n", model);
    return -1;
  }
  snprintf(tok, sizeof(tok), "%s/tokens.txt", sv_dir);

  SherpaOnnxOfflineRecognizerConfig cfg;
  memset(&cfg, 0, sizeof(cfg));
  cfg.feat_config.sample_rate = 16000;
  cfg.feat_config.feature_dim = 80;
  cfg.model_config.sense_voice.model = model;
  cfg.model_config.sense_voice.language = "auto";
  cfg.model_config.sense_voice.use_itn = 1;
  cfg.model_config.tokens = tok;
  cfg.model_config.num_threads = threads;
  cfg.model_config.debug = 0;
  cfg.model_config.provider = "cpu";
  cfg.decoding_method = "greedy_search";

  double t0 = now_ms();
  g_asr = SherpaOnnxCreateOfflineRecognizer(&cfg);
  if (!g_asr) {
    fprintf(stderr, "[asr] SherpaOnnxCreateOfflineRecognizer failed for %s\n",
            sv_dir);
    return -1;
  }
  printf("[asr] SenseVoice loaded from %s in %.0f ms (rss=%ldMB)\n", sv_dir,
         now_ms() - t0, peak_rss_mb());
  return 0;
}

// Pick a model file in `dir` whose name contains `needle` and ends with .onnx,
// preferring the int8 quantized variant when one exists.
static int find_model_file(const char *dir, const char *needle, char *out,
                           size_t out_cap) {
  DIR *d = opendir(dir);
  if (!d) return -1;
  char best[1200] = "";
  struct dirent *e;
  while ((e = readdir(d)) != NULL) {
    const char *n = e->d_name;
    if (!strstr(n, needle) || !strstr(n, ".onnx")) continue;
    if (strstr(n, "int8") != NULL) {
      snprintf(best, sizeof(best), "%s", n);
      break;
    }
    if (!best[0]) snprintf(best, sizeof(best), "%s", n);
  }
  closedir(d);
  if (!best[0]) return -1;
  snprintf(out, out_cap, "%s/%s", dir, best);
  return 0;
}

static int load_stream(const char *dir, int threads) {
  char enc[1200], dec[1200], joi[1200], tok[1200];
  if (find_model_file(dir, "encoder", enc, sizeof(enc)) != 0 ||
      find_model_file(dir, "decoder", dec, sizeof(dec)) != 0 ||
      find_model_file(dir, "joiner", joi, sizeof(joi)) != 0) {
    fprintf(stderr,
            "[stream-asr] transducer files missing in %s — streaming partials disabled\n",
            dir);
    return -1;
  }
  snprintf(tok, sizeof(tok), "%s/tokens.txt", dir);
  if (!path_readable(tok)) {
    fprintf(stderr, "[stream-asr] tokens.txt missing in %s — streaming partials disabled\n",
            dir);
    return -1;
  }

  SherpaOnnxOnlineRecognizerConfig cfg;
  memset(&cfg, 0, sizeof(cfg));
  cfg.feat_config.sample_rate = 16000;
  cfg.feat_config.feature_dim = 80;
  cfg.model_config.transducer.encoder = enc;
  cfg.model_config.transducer.decoder = dec;
  cfg.model_config.transducer.joiner = joi;
  cfg.model_config.tokens = tok;
  cfg.model_config.num_threads = threads;
  cfg.model_config.debug = 0;
  cfg.model_config.provider = "cpu";
  cfg.decoding_method = "greedy_search";
  cfg.max_active_paths = 4;
  cfg.enable_endpoint = 0;

  double t0 = now_ms();
  g_stream = SherpaOnnxCreateOnlineRecognizer(&cfg);
  if (!g_stream) {
    fprintf(stderr, "[stream-asr] SherpaOnnxCreateOnlineRecognizer failed for %s\n",
            dir);
    return -1;
  }
  printf("[stream-asr] streaming model loaded from %s in %.0f ms (threads=%d rss=%ldMB)\n",
         dir, now_ms() - t0, threads, peak_rss_mb());
  return 0;
}

int main(int argc, char **argv) {
  (void)argc;
  (void)argv;
  setvbuf(stdout, NULL, _IONBF, 0);
  setvbuf(stderr, NULL, _IONBF, 0);
  signal(SIGPIPE, SIG_IGN);

  const char *home = getenv("HOME");
  if (!home) home = "/data/data/com.termux/files/home";
  const char *voice_home = getenv("SHERPA_HOME");
  char vhome[1200];
  if (!voice_home || !*voice_home) {
    snprintf(vhome, sizeof(vhome), "%s/voice-bench", home);
    voice_home = vhome;
  }

  char melo_dir[1200], sv_dir[1200], stream_dir[1200];
  char diar_seg_dir[1200], diar_embedding[1200];
  diar_seg_dir[0] = '\0';
  diar_embedding[0] = '\0';
  const char *env_melo = getenv("SHERPA_MELO_DIR");
  const char *env_sv = getenv("SHERPA_SENSEVOICE_DIR");
  const char *env_stream = getenv("SHERPA_STREAM_DIR");
  const char *env_diar_seg = getenv("SHERPA_DIAR_SEGMENTATION_DIR");
  const char *env_diar_emb = getenv("SHERPA_DIAR_EMBEDDING");
  if (env_diar_seg && *env_diar_seg) snprintf(diar_seg_dir, sizeof(diar_seg_dir), "%s", env_diar_seg);
  if (env_diar_emb && *env_diar_emb) snprintf(diar_embedding, sizeof(diar_embedding), "%s", env_diar_emb);
  if (env_melo && *env_melo) {
    snprintf(melo_dir, sizeof(melo_dir), "%s", env_melo);
  } else {
    snprintf(melo_dir, sizeof(melo_dir),
             "%s/models-dl/melo/vits-melo-tts-zh_en", voice_home);
  }
  if (env_sv && *env_sv) {
    snprintf(sv_dir, sizeof(sv_dir), "%s", env_sv);
  } else {
    snprintf(sv_dir, sizeof(sv_dir), "%s/models/sense-voice", voice_home);
  }
  if (env_stream && *env_stream) {
    snprintf(stream_dir, sizeof(stream_dir), "%s", env_stream);
  } else {
    snprintf(stream_dir, sizeof(stream_dir),
             "%s/models-dl/streaming/szh14m", voice_home);
  }

  int base_threads = 4;
  const char *env_th = getenv("SHERPA_THREADS");
  if (env_th && atoi(env_th) > 0) base_threads = atoi(env_th);
  g_tts_threads = base_threads;
  g_asr_threads = base_threads;
  g_stream_threads = base_threads;
  g_diar_threads = base_threads;
  const char *env_diar_th = getenv("SHERPA_DIAR_THREADS");
  if (env_diar_th && atoi(env_diar_th) > 0) g_diar_threads = atoi(env_diar_th);
  const char *env_diar_cl = getenv("SHERPA_DIAR_CLUSTERS");
  if (env_diar_cl && atoi(env_diar_cl) > 0) g_diar_clusters = atoi(env_diar_cl);
  const char *env_diar_thd = getenv("SHERPA_DIAR_THRESHOLD");
  if (env_diar_thd && atof(env_diar_thd) > 0.0f) g_diar_threshold = (float)atof(env_diar_thd);
  const char *env_tts_th = getenv("SHERPA_TTS_THREADS");
  if (env_tts_th && atoi(env_tts_th) > 0) g_tts_threads = atoi(env_tts_th);
  const char *env_asr_th = getenv("SHERPA_ASR_THREADS");
  if (env_asr_th && atoi(env_asr_th) > 0) g_asr_threads = atoi(env_asr_th);
  g_stream_threads = g_asr_threads;
  const char *env_stream_th = getenv("SHERPA_STREAM_THREADS");
  if (env_stream_th && atoi(env_stream_th) > 0) g_stream_threads = atoi(env_stream_th);
  int port = 8788;
  const char *env_port = getenv("SHERPA_PORT");
  if (env_port && atoi(env_port) > 0) port = atoi(env_port);
  const char *bind_host = getenv("SHERPA_BIND");
  if (!bind_host || !*bind_host) bind_host = "0.0.0.0";

  printf("sherpa-voice-sidecar starting (home=%s, tts_threads=%d asr_threads=%d stream_threads=%d diar_threads=%d)\n",
         voice_home, g_tts_threads, g_asr_threads, g_stream_threads, g_diar_threads);
  if (dir_readable(melo_dir)) load_tts(melo_dir, g_tts_threads);
  else fprintf(stderr, "[tts] dir not readable: %s — TTS disabled\n", melo_dir);
  if (dir_readable(sv_dir)) load_asr(sv_dir, g_asr_threads);
  else fprintf(stderr, "[asr] dir not readable: %s — ASR disabled\n", sv_dir);
  if (dir_readable(stream_dir)) load_stream(stream_dir, g_stream_threads);
  else fprintf(stderr, "[stream-asr] dir not readable: %s — streaming ASR disabled\n",
               stream_dir);
  if (diar_seg_dir[0] && diar_embedding[0] && dir_readable(diar_seg_dir)) {
    load_diar(diar_seg_dir, diar_embedding, g_diar_threads);
  } else if (diar_seg_dir[0] || diar_embedding[0]) {
    fprintf(stderr,
            "[diarize] diarization disabled: both SHERPA_DIAR_SEGMENTATION_DIR "
            "(dir with model.onnx) and SHERPA_DIAR_EMBEDDING (path to the "
            "speaker-embedding .onnx) must be set\n");
  }

  if (!g_tts && !g_asr && !g_stream && !g_diar) {
    fprintf(stderr, "no TTS, ASR or diarization engine loaded; exiting\n");
    return 1;
  }

  int srv = socket(AF_INET, SOCK_STREAM, 0);
  if (srv < 0) {
    perror("socket");
    return 1;
  }
  int one = 1;
  setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));

  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons((uint16_t)port);
  if (inet_pton(AF_INET, bind_host, &addr.sin_addr) != 1) {
    fprintf(stderr, "invalid bind address %s\n", bind_host);
    return 1;
  }
  if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    perror("bind");
    return 1;
  }
  if (listen(srv, 16) != 0) {
    perror("listen");
    return 1;
  }

  printf("sherpa-voice-sidecar listening on %s:%d (tts=%d asr=%d stream=%d diarize=%d)\n",
         bind_host, port, g_tts ? 1 : 0, g_asr ? 1 : 0, g_stream ? 1 : 0,
         g_diar ? 1 : 0);

  for (;;) {
    struct sockaddr_in caddr;
    socklen_t clen = sizeof(caddr);
    int cfd = accept(srv, (struct sockaddr *)&caddr, &clen);
    if (cfd < 0) {
      if (errno == EINTR) continue;
      perror("accept");
      continue;
    }
    pthread_t th;
    if (pthread_create(&th, NULL, conn_thread, (void *)(intptr_t)cfd) != 0) {
      close(cfd);
    } else {
      pthread_detach(th);
    }
  }
}
