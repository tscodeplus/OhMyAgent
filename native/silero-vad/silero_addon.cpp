// Minimal N-API addon around the ONNX Runtime C++ API.
// Build: scripts/build-silero-addon.sh on Termux (system onnxruntime package)
// or scripts/build-silero-addon.mjs on Windows/macOS/Linux (downloads the
// official ONNX Runtime SDK into native/silero-vad/.cache). The JS runner can
// fall back to the optional onnxruntime-node native package; there is no WASM
// fallback.
#include <node_api.h>
#include <onnxruntime_cxx_api.h>

#include <cstdint>
#include <cstring>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

namespace {

#ifdef _WIN32
std::wstring to_ort_path(const std::string& path) {
  if (path.empty()) return std::wstring();
  const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path.data(),
                                      static_cast<int>(path.size()), nullptr, 0);
  if (size <= 0) throw std::runtime_error("modelPath is not valid UTF-8");
  std::wstring wide(static_cast<size_t>(size), L'\0');
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path.data(),
                          static_cast<int>(path.size()), wide.data(), size) != size) {
    throw std::runtime_error("failed to convert modelPath to UTF-16");
  }
  return wide;
}
#else
std::string to_ort_path(const std::string& path) {
  return path;
}
#endif

struct Engine {
  Ort::Env env;
  Ort::SessionOptions options;
  std::unique_ptr<Ort::Session> session;
  std::unique_ptr<Ort::MemoryInfo> memory_info;

  explicit Engine(const char* model_path)
      : env(ORT_LOGGING_LEVEL_ERROR, "ohmyagent-vad") {
    options.SetIntraOpNumThreads(1);
    options.SetInterOpNumThreads(1);
    options.SetGraphOptimizationLevel(GraphOptimizationLevel::ORT_ENABLE_ALL);
    const auto ort_path = to_ort_path(model_path);
    session = std::make_unique<Ort::Session>(env, ort_path.c_str(), options);
    memory_info = std::make_unique<Ort::MemoryInfo>(
        Ort::MemoryInfo::CreateCpu(OrtArenaAllocator, OrtMemTypeDefault));
  }
};

void finalize_engine(napi_env /*env*/, void* data, void* /*hint*/) {
  delete static_cast<Engine*>(data);
}

std::string read_string(napi_env env, napi_value value) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) {
    throw std::runtime_error("expected a string argument");
  }
  std::string out(length, '\0');
  if (length > 0 &&
      napi_get_value_string_utf8(env, value, out.data(), length + 1, &length) != napi_ok) {
    throw std::runtime_error("failed to read string argument");
  }
  return out;
}

napi_value create_engine(napi_env env, napi_callback_info info) {
  try {
    size_t argc = 1;
    napi_value argv[1];
    if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
      napi_throw_type_error(env, nullptr, "createEngine(modelPath) requires one string argument");
      return nullptr;
    }
    const std::string model_path = read_string(env, argv[0]);
    if (model_path.empty()) {
      napi_throw_type_error(env, nullptr, "modelPath must not be empty");
      return nullptr;
    }
    Engine* engine = new Engine(model_path.c_str());
    napi_value result;
    if (napi_create_external(env, engine, finalize_engine, nullptr, &result) != napi_ok) {
      delete engine;
      napi_throw_error(env, nullptr, "failed to wrap native VAD engine");
      return nullptr;
    }
    return result;
  } catch (const std::exception& err) {
    napi_throw_error(env, nullptr, err.what());
    return nullptr;
  } catch (...) {
    napi_throw_error(env, nullptr, "native Silero VAD engine initialization failed");
    return nullptr;
  }
}

napi_value run_frame(napi_env env, napi_callback_info info) {
  try {
    size_t argc = 4;
    napi_value argv[4];
    if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 4) {
      napi_throw_type_error(
          env, nullptr,
          "runFrame(engine, inputFloat32, stateFloat32, sampleRate) requires four arguments");
      return nullptr;
    }

    void* raw_engine = nullptr;
    if (napi_get_value_external(env, argv[0], &raw_engine) != napi_ok || !raw_engine) {
      napi_throw_type_error(env, nullptr, "engine must be a native VAD engine");
      return nullptr;
    }
    Engine* engine = static_cast<Engine*>(raw_engine);

    auto read_float32 = [env](napi_value value, void** data_out, size_t* length_out) {
      napi_typedarray_type type;
      size_t length = 0;
      void* data = nullptr;
      napi_value array_buffer;
      size_t byte_offset = 0;
      if (napi_get_typedarray_info(env, value, &type, &length, &data, &array_buffer, &byte_offset) !=
              napi_ok ||
          type != napi_float32_array) {
        throw std::runtime_error("expected a Float32Array");
      }
      *data_out = data;
      *length_out = length;
    };

    void* input_data = nullptr;
    size_t input_length = 0;
    read_float32(argv[1], &input_data, &input_length);
    void* state_data = nullptr;
    size_t state_length = 0;
    read_float32(argv[2], &state_data, &state_length);
    if (input_length < 1) throw std::runtime_error("input frame must not be empty");
    if (state_length < 256) throw std::runtime_error("state buffer must contain at least 256 floats");

    double sample_rate_value = 16000.0;
    if (napi_get_value_double(env, argv[3], &sample_rate_value) != napi_ok ||
        !(sample_rate_value > 0)) {
      sample_rate_value = 16000.0;
    }
    int64_t sample_rate = static_cast<int64_t>(sample_rate_value);

    const int64_t input_shape[2] = {1, static_cast<int64_t>(input_length)};
    const int64_t state_shape[3] = {2, 1, 128};
    int64_t sr_value = sample_rate;

    std::vector<Ort::Value> inputs;
    inputs.reserve(3);
    inputs.push_back(Ort::Value::CreateTensor<float>(
        *engine->memory_info, static_cast<float*>(input_data), input_length, input_shape, 2));
    inputs.push_back(Ort::Value::CreateTensor<float>(
        *engine->memory_info, static_cast<float*>(state_data), state_length, state_shape, 3));
    inputs.push_back(Ort::Value::CreateTensor<int64_t>(
        *engine->memory_info, &sr_value, 1, nullptr, 0));

    const char* input_names[] = {"input", "state", "sr"};
    const char* output_names[] = {"output", "stateN"};
    std::vector<Ort::Value> outputs = engine->session->Run(
        Ort::RunOptions{nullptr}, input_names, inputs.data(), inputs.size(), output_names, 2);
    if (outputs.size() < 2) throw std::runtime_error("Silero model returned fewer than 2 outputs");

    const float probability = outputs[0].GetTensorMutableData<float>()[0];
    const float* next_state = outputs[1].GetTensorMutableData<float>();
    std::memcpy(state_data, next_state, 256 * sizeof(float));

    napi_value result;
    if (napi_create_double(env, static_cast<double>(probability), &result) != napi_ok) {
      napi_throw_error(env, nullptr, "failed to create VAD probability result");
      return nullptr;
    }
    return result;
  } catch (const std::exception& err) {
    napi_throw_error(env, nullptr, err.what());
    return nullptr;
  } catch (...) {
    napi_throw_error(env, nullptr, "native Silero VAD frame inference failed");
    return nullptr;
  }
}

napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
      {"createEngine", nullptr, create_engine, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"runFrame", nullptr, run_frame, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  if (napi_define_properties(env, exports,
                             sizeof(properties) / sizeof(properties[0]),
                             properties) != napi_ok) {
    napi_throw_error(env, nullptr, "failed to define native Silero VAD exports");
    return nullptr;
  }
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
