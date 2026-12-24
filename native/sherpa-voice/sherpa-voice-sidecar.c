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
//   SHERPA_THREADS         ONNX intra-op threads (default 4; 8 measured slower
//                          on SM8350 due to big.LITTLE scheduling)
//   SHERPA_HOME            base dir for models (default $HOME/voice-bench)
//   SHERPA_MELO_DIR        MeloTTS model dir (default $SHERPA_HOME/models-dl/
//                          melo/vits-melo-tts-zh_en); TTS disabled if absent
//   SHERPA_SENSEVOICE_DIR  SenseVoice dir (default $SHERPA_HOME/models/
//                          sense-voice); ASR disabled if absent
//
// Endpoints (one request per connection, no TLS — trusted device/LAN only):
//   GET  /health
//        -> 200 JSON {"ok":true,"tts":1,"asr":1,"tts_sr":44100}
//
//   POST /stt?sr=16000
//        body: raw mono PCM16LE at `sr` (default 16000), OR a complete WAV file
//              (RIFF...WAVE, sample rate read from the header and resampled).
//        -> 200 text/plain; charset=utf-8 transcript.
//
//   POST /tts?sr=24000&sid=0&speed=1.0
//        body: UTF-8 text (one clause).
//        -> 200 audio/pcm, chunked transfer, mono PCM16LE at `sr` (the engine
//           native rate, e.g. 44100, is linearly resampled to `sr`). The
//           response is aborted early if the client closes the connection,
//           which is the barge-in/cancel path.
//
// The inference calls are serialized by one mutex: ONNX Runtime sessions are
// thread-safe for Run, but the offline stream/tts handles are used serially and
// the phone's CPU is already saturated by 4 threads; a barge-in closes the TTS
// connection, the send callback notices EPIPE and stops generation, releasing
// the mutex for the next ASR request.
// ============================================================================

#define _GNU_SOURCE
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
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
static int g_tts_native_sr = 44100;
static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;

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

  pthread_mutex_lock(&g_mu);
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
  pthread_mutex_unlock(&g_mu);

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
  pthread_mutex_lock(&g_mu);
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
  pthread_mutex_unlock(&g_mu);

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

static void handle_health(int fd) {
  char body[256];
  int n = snprintf(body, sizeof(body),
                   "{\"ok\":true,\"tts\":%s,\"asr\":%s,\"tts_sr\":%d}",
                   g_tts ? "true" : "false", g_asr ? "true" : "false",
                   g_tts_native_sr);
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
               strcmp(req.path, "/tts") == 0) {
      handle_tts(fd, &req);
    } else {
      send_text(fd, 404, "Not Found", "text/plain; charset=utf-8",
                "sherpa-voice-sidecar: use GET /health, POST /stt, POST /tts");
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

  char melo_dir[1200], sv_dir[1200];
  const char *env_melo = getenv("SHERPA_MELO_DIR");
  const char *env_sv = getenv("SHERPA_SENSEVOICE_DIR");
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

  int threads = 4;
  const char *env_th = getenv("SHERPA_THREADS");
  if (env_th && atoi(env_th) > 0) threads = atoi(env_th);
  int port = 8788;
  const char *env_port = getenv("SHERPA_PORT");
  if (env_port && atoi(env_port) > 0) port = atoi(env_port);
  const char *bind_host = getenv("SHERPA_BIND");
  if (!bind_host || !*bind_host) bind_host = "0.0.0.0";

  printf("sherpa-voice-sidecar starting (home=%s, threads=%d)\n", voice_home,
         threads);
  if (dir_readable(melo_dir)) load_tts(melo_dir, threads);
  else fprintf(stderr, "[tts] dir not readable: %s — TTS disabled\n", melo_dir);
  if (dir_readable(sv_dir)) load_asr(sv_dir, threads);
  else fprintf(stderr, "[asr] dir not readable: %s — ASR disabled\n", sv_dir);

  if (!g_tts && !g_asr) {
    fprintf(stderr, "no TTS or ASR engine loaded; exiting\n");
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

  printf("sherpa-voice-sidecar listening on %s:%d (tts=%d asr=%d)\n", bind_host,
         port, g_tts ? 1 : 0, g_asr ? 1 : 0);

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
