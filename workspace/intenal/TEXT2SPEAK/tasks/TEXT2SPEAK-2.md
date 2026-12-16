# TEXT2SPEAK-2 — Tests: retire Piper suite, native host contract, permissions

- Stage: done
- Role: tester
- Lane: test
- Priority: P1
- Type: chore
- Branch: n/a
- Requirement rev: 1
- Spec: .scratch/text2speak-1/spec.md
- Ticket: n/a
- Touch: tests/cache.test.js, tests/phonemes.test.js, tests/constants.test.js, tests/extension.test.js, tests/native.test.js

## Requirements

The extension now uses the VieNeu native messaging host (Piper retired). Update the test suite: delete or rewrite tests/cache.test.js and tests/phonemes.test.js (they import deleted lib/piper/*), update tests/constants.test.js to the new constants contract (no PIPER_VOICES/HF_MIRRORS/INIT_TOTAL_MS; MSG/DEFAULTS/native values), update tests/extension.test.js (permissions exactly storage+offscreen+nativeMessaging, manifest v3.1.0, referenced files exist, no lib/piper or vendor references, host/ files present, docs exist), and add tests/native.test.js covering lib/native.js (4-byte LE framing, frame shape {seq,final,sample_rate,duration_ms,audio_b64}, done/error handling, size cap). Full npm test green. No src edits.

## Acceptance

- [x] Piper-only tests removed or rewritten; no imports of deleted lib/piper/**
- [x] constants/extension tests match the new contract and permissions
- [x] tests/native.test.js covers framing/frames/errors/size cap
- [x] full npm test green, no src edits
