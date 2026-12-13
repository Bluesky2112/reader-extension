# Third-party code bundled with this extension

MV3 forbids remote code, so every executable asset is checked in under
`vendor/`. Model weights are data and are downloaded at runtime (see
`docs/why-piper.html`).

| Path | Project | Version | License | Source |
| --- | --- | --- | --- | --- |
| `vendor/ort/ort.wasm.min.mjs` | ONNX Runtime Web | 1.20.1 | MIT | https://github.com/microsoft/onnxruntime |
| `vendor/ort/ort-wasm-simd-threaded.mjs` | ONNX Runtime Web | 1.20.1 | MIT | https://github.com/microsoft/onnxruntime |
| `vendor/ort/ort-wasm-simd-threaded.wasm` | ONNX Runtime Web | 1.20.1 | MIT | https://github.com/microsoft/onnxruntime |
| `vendor/piper/piper_phonemize.js` | piper-wasm (Piper + espeak-ng) | 1.0.0 | MIT wrapper, GPL-3.0 espeak-ng | https://github.com/diffusion-studio/piper-wasm |
| `vendor/piper/piper_phonemize.wasm` | piper-wasm (Piper + espeak-ng) | 1.0.0 | MIT wrapper, GPL-3.0 espeak-ng | https://github.com/diffusion-studio/piper-wasm |
| `vendor/piper/piper_phonemize.data` | piper-wasm (espeak-ng data) | 1.0.0 | GPL-3.0 | https://github.com/espeak-ng/espeak-ng |

## Local modifications

- `vendor/piper/piper_phonemize.js`: two appended lines - a comment
  (`// Patch (reader-extension): expose the factory as an ES module export.`) and
  `export { createPiperPhonemize };` - so the Emscripten factory can be imported
  as an ES module. No other changes to any vendored file.

## Licences

Full texts are bundled next to the binaries:

- `vendor/ort/LICENSE` - ONNX Runtime, MIT (Copyright (c) Microsoft Corporation).
- `vendor/piper/LICENSE` - the piper-wasm wrapper notice (MIT) plus the build
  provenance of the three `piper_phonemize.*` files.
- `vendor/piper/LICENSE.piper` - Piper, MIT (Copyright (c) 2022 Michael Hansen).
- `vendor/piper/LICENSE.espeak-ng` - GNU General Public License v3.0, the full
  text for the bundled espeak-ng runtime and `piper_phonemize.data`.

### GPL-3.0 corresponding source offer (espeak-ng)

The bundled `piper_phonemize.wasm` / `piper_phonemize.data` contain unmodified
espeak-ng code and data compiled with Emscripten. The corresponding sources are:

- espeak-ng: <https://github.com/espeak-ng/espeak-ng> (the build recipe pins
  `https://github.com/rhasspy/espeak-ng`),
- piper-phonemize: <https://github.com/wide-video/piper-phonemize>,
- the exact build steps and generated output:
  <https://github.com/diffusion-studio/piper-wasm> (its `build/` directory is
  what this extension ships), derived from
  <https://github.com/wide-video/piper-wasm>.

The only local change is the two-line ES-module export in
`piper_phonemize.js` described above; no C/C++ source was modified.

## Models shipped by this extension

- `vi_VN-vais1000-medium` from
  [rhasspy/piper-voices](https://huggingface.co/rhasspy/piper-voices) (MIT for the
  Piper voices repository; the voice has its own model card describing the
  training data).

`vi_VN-vivos-x_low` is **not shipped**: its `phoneme_id_map` has no Vietnamese
tone marks or tone digits, so it reads Vietnamese flat (wrong tones). It is
documented as excluded in `docs/why-piper.html`.
