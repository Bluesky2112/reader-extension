# reader-extension (TEXT2SPEAK)

- Client: intenal
- Status: active
- Repo: F:\source\task-management\projects\reader-extension
- Deploy: n/a
- Tests required: yes
- Glossary: n/a
- ADR dir: n/a
- Spec dir: n/a

## Requirement

update lại cách đọc bằng:
Engine mặc định	vieneu (TtsConfig.engine), provider id vieneu:v3-turbo:onnx
Thư viện	vieneu 3.8.5 + onnxruntime 1.32.0, soundfile 0.14, librosa 0.11 — runtime riêng .venvs/tts
Model	VieNeu v3 Turbo trong client/models/vieneu (MOSS audio-tokenizer ONNX: moss_audio_tokenizer_encode/decode, meta codec_browser_onnx_meta.json)
Giọng mặc định	Adam bựa (voice_id), 25 giọng có sẵn trong %APPDATA%\CVSS\voices\voices.json (Trúc Ly, Mai Anh, Thiện Minh…)
Tốc độ	speed = 1.0, sample rate 48 kHz
