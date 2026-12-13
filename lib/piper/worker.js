// Module worker that owns the Piper engine.
//
// Running inference in a worker keeps the offscreen document responsive: stop
// requests, playback and status updates are handled while the WASM model runs.

import { PiperEngine, runtimeInfo } from './engine.js';

let engine = null;
let initPromise = null;
let initVoice = null;
let queue = Promise.resolve();
// Bumped by 'reset' so an in-flight init cannot resurrect a disposed engine.
let generation = 0;
const stoppedUtterances = new Set();

const post = (message, transfer) => self.postMessage(message, transfer || []);
const errorMessage = (error) => String(error?.message || error);

function startInit(voiceId, download) {
  if (engine && engine.ready && engine.voiceId === voiceId) {
    post({ type: 'ready', voiceId });
    return Promise.resolve();
  }
  if (initPromise) {
    if (initVoice === voiceId) return initPromise;
    return initPromise.catch(() => {}).then(() => startInit(voiceId, download));
  }

  if (engine && engine.voiceId !== voiceId) {
    engine.dispose();
    engine = null;
  }

  let lastProgressAt = 0;
  let lastLoaded = -1;
  const myGeneration = generation;
  const superseded = () => generation !== myGeneration;

  const nextEngine = new PiperEngine(voiceId, {
    onStatus: (status) => {
      if (superseded()) return;
      const now = Date.now();
      const loaded = status.progress?.loaded ?? -1;
      const isProgress = status.phase === 'download';
      if (isProgress && now - lastProgressAt < 120 && loaded !== -1 && loaded !== lastLoaded) return;
      lastProgressAt = now;
      lastLoaded = loaded;
      post({ type: 'status', runtime: runtimeInfo(), ...status });
    },
  });
  engine = nextEngine;

  const chain = nextEngine
    .init({ download })
    .then(async () => {
      if (superseded()) return;
      post({ type: 'status', voiceId, state: 'loading', phase: 'warmup', runtime: runtimeInfo() });
      await nextEngine.warmup();
      if (superseded()) return;
      post({ type: 'ready', voiceId, runtime: runtimeInfo() });
    })
    .catch((error) => {
      if (superseded()) throw error;
      post({ type: 'status', voiceId, state: 'error', message: errorMessage(error), code: error?.code });
      if (engine === nextEngine) {
        engine = null;
      }
      throw error;
    })
    .finally(() => {
      if (initPromise === chain) {
        initPromise = null;
        initVoice = null;
      }
    });
  initPromise = chain;
  initVoice = voiceId;

  // The rejection is also reported to the offscreen document through `status`;
  // swallow it here so the message queue keeps flowing.
  initPromise.catch(() => {});
  return initPromise;
}

async function synthesize(message) {
  const { id, utteranceId, text, speed } = message;
  if (stoppedUtterances.has(utteranceId)) {
    post({ type: 'cancelled', id, utteranceId });
    return;
  }
  if (!engine || !engine.ready) {
    post({ type: 'error', id, utteranceId, message: 'Engine chưa sẵn sàng' });
    return;
  }
  try {
    const result = await engine.synthesize(text, { speed });
    if (!result || stoppedUtterances.has(utteranceId)) {
      post({ type: 'cancelled', id, utteranceId });
      return;
    }
    post({ type: 'audio', id, utteranceId, pcm: result.pcm, sampleRate: result.sampleRate }, [result.pcm.buffer]);
  } catch (error) {
    post({ type: 'error', id, utteranceId, message: errorMessage(error) });
  }
}

self.onmessage = (event) => {
  const message = event.data || {};
  switch (message.type) {
    case 'init': {
      // A new utterance invalidates cancellation flags of older ones.
      stoppedUtterances.clear();
      // Capture the generation at *enqueue*: a reset that lands while this job
      // waits in the queue must drop it, not start an engine nobody asked for.
      const gen = generation;
      queue = queue
        .then(() => {
          if (gen !== generation) return;
          return startInit(message.voiceId, message.download !== false);
        })
        .catch(() => {});
      break;
    }
    case 'synth':
      queue = queue.then(() => synthesize(message));
      break;
    case 'stop':
      if (message.utteranceId) stoppedUtterances.add(message.utteranceId);
      break;
    case 'reset':
      generation += 1;
      // Drop everything still queued (a pending init, queued synth jobs): the
      // engine they would use has just been disposed.
      queue = Promise.resolve();
      initPromise = null;
      initVoice = null;
      if (engine) {
        engine.dispose();
        engine.disposePhonemizer();
      }
      engine = null;
      stoppedUtterances.clear();
      post({ type: 'reset-done' });
      break;
    default:
      break;
  }
};
