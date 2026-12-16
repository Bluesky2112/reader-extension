# TEXT2SPEAK-3 — Host: load guard must cover only the model load, not the whole job

- Stage: done
- Role: coder
- Lane: impl
- Priority: P2
- Type: bug
- Branch: n/a
- Requirement rev: 1
- Spec: .scratch/text2speak-1/spec.md
- Ticket: n/a
- Touch: host/host.py

## Requirements

host/host.py _arm_load_guard() wraps _run(), so a cold speak includes engine.load() plus every sentence: the 120s timer measures the whole job. At the 20k-char cap (~222 sentences, 0.27-0.8s each) a slow machine exits mid-read with a false 'model load exceeded 120s' log and a host-crash fallback. Fix: when the engine is not loaded, call a guarded engine.load() before _run(), and let the guard cover only that load (or give sentences their own per-sentence timeout). Add a regression test if feasible (bad model -> MODEL_MISSING, host alive; slow load -> guard exits only during load). Found in the TEXT2SPEAK final review.

## Acceptance

- [x] Load guard covers only engine.load, not the whole job
- [x] Failed load -> MODEL_MISSING + host alive (no guard fire)
- [x] 96/96 tests + host smoke green
