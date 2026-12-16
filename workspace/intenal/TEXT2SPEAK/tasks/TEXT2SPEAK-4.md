# TEXT2SPEAK-4 — Tests: host load-guard scope (TEXT2SPEAK-3)

- Stage: done
- Role: tester
- Lane: test
- Priority: P2
- Type: chore
- Branch: n/a
- Requirement rev: 1
- Spec: .scratch/text2speak-1/spec.md
- Ticket: n/a
- Touch: tests/host-protocol.test.js

## Requirements

Regression coverage for the load-guard scope fix: bad model -> MODEL_MISSING reply, host stays alive past the guard and answers status/ping, EOF exits 0; a cold speak with many sentences is not killed by the 120s load guard (use a small sentence cap / fake engine if the real model is too slow); keep npm test green. Tests only, no src edits.

## Acceptance

- [x] bad-model host stays alive + MODEL_MISSING
- [x] load guard covers only the load
- [x] full npm test green
- [x] no src edits
