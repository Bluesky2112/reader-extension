// Unit tests for lib/playback.js - the gapless scheduling queue.
//
// The player takes injectable audio factories, so it can be exercised in Node
// with fake buffers/sources and a mutable clock. No browser, no AudioContext.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PLAYBACK_STATES,
  PlaybackController,
  SpeechPlayer,
  SystemSpeaker,
} from '../lib/playback.js';

// ---------------------------------------------------------------------------
// fakes / helpers
// ---------------------------------------------------------------------------

function makeSource() {
  return {
    onended: null,
    startAt: null,
    started: 0,
    stopped: 0,
    playbackRate: { value: 1 },
    start(startAt) {
      this.started += 1;
      this.startAt = startAt;
    },
    stop() {
      this.stopped += 1;
    },
  };
}

/**
 * Build a player around fake audio nodes.
 * - durations[i] drives the duration of the i-th created buffer.
 * - clock.t is the mutable audio time returned by now().
 * - onCreateSource lets a test mutate a source before it is returned.
 */
function makePlayer(options = {}) {
  const clock = options.clock || { t: 0 };
  const sources = [];
  const state = { drained: 0, bufferCalls: 0 };

  const player = new SpeechPlayer({
    createBuffer: () => {
      state.bufferCalls += 1;
      const duration = options.durations ? options.durations[sources.length] : undefined;
      return { duration: duration ?? 1 };
    },
    createSource: (buffer) => {
      const source = makeSource();
      source.buffer = buffer;
      options.onCreateSource?.(source, sources.length);
      sources.push(source);
      return source;
    },
    now: () => clock.t,
    lead: options.lead,
    gap: options.gap,
    onDrained: () => {
      state.drained += 1;
    },
    suspendAudio: options.suspendAudio,
    resumeAudio: options.resumeAudio,
  });

  return { player, sources, clock, state };
}

const close = (actual, expected, label) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} !== ${expected}`);

const pcm = () => new Float32Array([0]);

// ---------------------------------------------------------------------------
// constructor validation
// ---------------------------------------------------------------------------

test('constructor throws when createBuffer/createSource are missing', () => {
  assert.throws(() => new SpeechPlayer(), TypeError);
  assert.throws(() => new SpeechPlayer({}), TypeError);
  assert.throws(() => new SpeechPlayer({ createBuffer() {} }), TypeError);
  assert.throws(() => new SpeechPlayer({ createSource() {} }), TypeError);
  assert.throws(() => new SpeechPlayer({ createBuffer: 1, createSource: 2 }), TypeError);
});

// ---------------------------------------------------------------------------
// scheduling
// ---------------------------------------------------------------------------

test('push schedules the first source at now+lead and the next after it', () => {
  const { player, sources } = makePlayer({ durations: [1, 1], lead: 0.05, gap: 0.03 });

  player.push(pcm(), 22050);
  player.push(pcm(), 22050);

  close(sources[0].startAt, 0.05, 'first start');
  // tail after first = 0.05 + 1.0 + 0.03 = 1.08
  close(sources[1].startAt, 1.08, 'second start');
  assert.equal(sources[0].started, 1);
  assert.equal(sources[1].started, 1);
});

test('push uses max(now+lead, previous end + gap)', () => {
  const { player, sources, clock } = makePlayer({ durations: [1, 1], lead: 0.05, gap: 0.03 });

  clock.t = 5;
  player.push(pcm(), 22050);
  close(sources[0].startAt, 5.05, 'first start (now+lead)');

  // Jump the clock far ahead: previous audio already ended, so now+lead wins.
  clock.t = 100;
  player.push(pcm(), 22050);
  close(sources[1].startAt, 100.05, 'second start (now+lead beats stale tail)');
});

test('push honours a custom gap and lead', () => {
  const { player, sources } = makePlayer({ durations: [1, 1], lead: 2, gap: 0.5 });

  player.push(pcm(), 22050);
  player.push(pcm(), 22050);

  close(sources[0].startAt, 2, 'first start with lead=2');
  // tail after first = 2 + 1 + 0.5 = 3.5
  close(sources[1].startAt, 3.5, 'second start with gap=0.5');
});

test('push uses the default lead/gap when none are supplied', () => {
  const { player, sources } = makePlayer({ durations: [1, 1] });
  player.push(pcm(), 22050);
  player.push(pcm(), 22050);
  close(sources[0].startAt, 0.05, 'default lead');
  close(sources[1].startAt, 1.08, 'default gap');
});

// ---------------------------------------------------------------------------
// pending / drained bookkeeping
// ---------------------------------------------------------------------------

test('pending increments on push and decrements on onended; onDrained fires once', () => {
  const { player, sources, state } = makePlayer({ durations: [1, 1] });

  player.push(pcm(), 22050);
  player.push(pcm(), 22050);
  assert.equal(player.pending, 2);

  sources[0].onended();
  assert.equal(player.pending, 1);
  assert.equal(state.drained, 0, 'must not drain while a source is still pending');

  sources[1].onended();
  assert.equal(player.pending, 0);
  assert.equal(state.drained, 1, 'onDrained fires exactly once');
});

test('onDrained is not called for an empty queue', () => {
  const { state } = makePlayer();
  assert.equal(state.drained, 0);
});

// ---------------------------------------------------------------------------
// stop()
// ---------------------------------------------------------------------------

test('push after stop() returns null and schedules nothing', () => {
  const { player, sources, state } = makePlayer({ durations: [1, 1] });

  player.push(pcm(), 22050);
  player.stop();
  assert.equal(player.stopped, true);

  const before = state.bufferCalls;
  const result = player.push(pcm(), 22050);

  assert.equal(result, null);
  assert.equal(state.bufferCalls, before, 'no buffer should be created after stop');
  assert.equal(sources.length, 1, 'no source should be created after stop');
  assert.equal(player.pending, 0);
});

test('stop() clears pending, stops every source and swallows already-stopped errors', () => {
  const { player, sources, state } = makePlayer({
    durations: [1, 1],
    onCreateSource: (source, index) => {
      if (index === 0) {
        source.stop = () => {
          throw new Error('already stopped');
        };
      }
    },
  });

  player.push(pcm(), 22050);
  player.push(pcm(), 22050);
  assert.equal(player.pending, 2);

  assert.doesNotThrow(() => player.stop());
  assert.equal(player.pending, 0);
  // The throwing source was still asked to stop (the throw is swallowed) ...
  assert.equal(sources[0].stopped, 0); // overridden stop does not count
  // ... and the normal source was actually stopped.
  assert.equal(sources[1].stopped, 1);
});

test('stop() nulls source.onended so late events cannot drain', () => {
  const { player, sources, state } = makePlayer({ durations: [1, 1] });

  player.push(pcm(), 22050);
  const lateHandler = sources[0].onended;
  assert.equal(typeof lateHandler, 'function');

  player.stop();

  for (const source of sources) assert.equal(source.onended, null);

  // Simulate a queued/late event firing the old handler after stop.
  lateHandler();
  assert.equal(player.pending, 0);
  assert.equal(state.drained, 0, 'onDrained must not fire after stop');
});

// ---------------------------------------------------------------------------
// playback rate (popup: 0.5x..2x)
// ---------------------------------------------------------------------------

test('push applies a rate: duration divided by rate and playbackRate set', () => {
  const { player, sources } = makePlayer({ durations: [2, 1], lead: 0.05, gap: 0 });

  player.push(pcm(), 48_000, 2);
  close(sources[0].startAt, 0.05, 'first start (now+lead)');
  assert.equal(sources[0].playbackRate.value, 2, 'rate 2 must be applied to the source');

  player.push(pcm(), 48_000);
  // The first chunk is 2 s long but plays in 1 s at 2x, so the next chunk is
  // scheduled after the *scaled* duration (0.05 + 1).
  close(sources[1].startAt, 1.05, 'second start after a rate-2 chunk');
  assert.equal(sources[1].playbackRate.value, 1, 'the default rate must leave playbackRate at 1');
});

test('push rate 0.5 doubles the scheduled duration', () => {
  const { player, sources } = makePlayer({ durations: [2, 2], lead: 0, gap: 0 });

  player.push(pcm(), 48_000, 0.5);
  player.push(pcm(), 48_000);

  assert.equal(sources[0].playbackRate.value, 0.5);
  close(sources[1].startAt, 4, '2 s at half speed occupies 4 s of the timeline');
  assert.equal(sources[1].playbackRate.value, 1);
});

test('push falls back to 1x for invalid rates', () => {
  const { player, sources } = makePlayer({ durations: [2, 1, 1], lead: 0, gap: 0 });

  player.push(pcm(), 48_000, 0);
  player.push(pcm(), 48_000, Number.NaN);
  player.push(pcm(), 48_000, -3);

  close(sources[1].startAt, 2, 'invalid rates must not stretch or shrink the timeline');
  close(sources[2].startAt, 3);
  for (const source of sources) {
    assert.equal(source.playbackRate.value, 1, 'invalid rates must not be written to playbackRate');
  }
});

// ---------------------------------------------------------------------------
// SpeechPlayer pause / resume (native AudioContext suspend/resume)
// ---------------------------------------------------------------------------

test('SpeechPlayer pause()/resume() call the audio adapters once and toggle paused', async () => {
  const calls = { suspend: 0, resume: 0 };
  const { player } = makePlayer({
    suspendAudio: async () => {
      calls.suspend += 1;
    },
    resumeAudio: async () => {
      calls.resume += 1;
    },
  });

  assert.equal(player.paused, false);
  assert.equal(await player.resume(), false, 'resume before pause is a no-op');
  assert.equal(calls.resume, 0, 'resume before pause must not touch the audio context');

  player.push(pcm(), 22050);
  assert.equal(await player.pause(), true);
  assert.equal(player.paused, true);
  assert.equal(calls.suspend, 1, 'suspendAudio is called once on the first pause');

  assert.equal(await player.pause(), false, 'pause is idempotent');
  assert.equal(calls.suspend, 1, 'an idempotent pause must not suspend twice');

  assert.equal(await player.resume(), true);
  assert.equal(player.paused, false);
  assert.equal(calls.resume, 1, 'resumeAudio is called once on the first resume');

  assert.equal(await player.resume(), false, 'resume is idempotent');
  assert.equal(calls.resume, 1, 'an idempotent resume must not resume twice');
});

test('SpeechPlayer push while paused still queues chunks in order', async () => {
  const { player, sources } = makePlayer({
    durations: [1, 1],
    lead: 0.05,
    gap: 0.03,
    suspendAudio: async () => {},
    resumeAudio: async () => {},
  });

  assert.equal(await player.pause(), true);
  assert.equal(player.paused, true);

  player.push(pcm(), 22050);
  player.push(pcm(), 22050);

  assert.equal(sources.length, 2, 'a paused player must still accept queued chunks');
  assert.equal(player.pending, 2);
  close(sources[0].startAt, 0.05, 'first chunk start while paused');
  close(sources[1].startAt, 1.08, 'second chunk start while paused');

  await player.resume();
  assert.equal(player.paused, false);
  assert.equal(sources.length, 2, 'resume must not replay or reschedule chunks');
  assert.equal(player.pending, 2);
});

test('SpeechPlayer stop() clears paused and pause()/resume() are no-ops after stop', async () => {
  const calls = { suspend: 0, resume: 0 };
  const { player, sources } = makePlayer({
    suspendAudio: async () => {
      calls.suspend += 1;
    },
    resumeAudio: async () => {
      calls.resume += 1;
    },
  });

  player.push(pcm(), 22050);
  assert.equal(await player.pause(), true);
  assert.equal(player.paused, true);

  player.stop();
  assert.equal(player.stopped, true);
  assert.equal(player.paused, false, 'stop clears the paused flag');
  assert.equal(sources[0].stopped, 1, 'stop still stops the queued source');

  assert.equal(await player.pause(), false, 'pause after stop is a no-op');
  assert.equal(await player.resume(), false, 'resume after stop is a no-op');
  assert.equal(calls.suspend, 1, 'pause after stop must not suspend the audio context');
  assert.equal(calls.resume, 0, 'resume after stop must not resume the audio context');
});

test('SpeechPlayer pause() leaves the player unpaused when suspendAudio rejects', async () => {
  const { player } = makePlayer({
    suspendAudio: async () => {
      throw new Error('suspend failed');
    },
  });

  await assert.rejects(() => player.pause(), /suspend failed/u);
  assert.equal(player.paused, false, 'a failed suspend must not mark the player paused');
});

// ---------------------------------------------------------------------------
// PlaybackController (engine-agnostic pause / resume / stop / update)
// ---------------------------------------------------------------------------

function makeController(options = {}) {
  const calls = { suspend: 0, resume: 0, pauseSpeech: 0, resumeSpeech: 0 };
  const controller = new PlaybackController({
    suspendAudio: async () => {
      calls.suspend += 1;
      if (options.suspendError) throw options.suspendError;
    },
    resumeAudio: async () => {
      calls.resume += 1;
      if (options.resumeError) throw options.resumeError;
    },
    pauseSpeech: () => {
      calls.pauseSpeech += 1;
      if (options.pauseSpeechError) throw options.pauseSpeechError;
    },
    resumeSpeech: () => {
      calls.resumeSpeech += 1;
      if (options.resumeSpeechError) throw options.resumeSpeechError;
    },
  });
  return { controller, calls };
}

test('PlaybackController (native): start -> playing, pause/resume suspend/resume audio once, stop -> idle', async () => {
  const { controller, calls } = makeController();

  assert.equal(controller.state, PLAYBACK_STATES.IDLE);
  assert.equal(controller.active, false);
  assert.equal(controller.engine, null);

  const started = controller.start('native', {
    rate: 1.25,
    voiceId: 'Adam bựa',
    voiceName: 'Adam bựa',
  });
  assert.equal(started.state, PLAYBACK_STATES.PLAYING);
  assert.equal(started.engine, 'native');
  assert.equal(controller.state, 'playing');
  assert.equal(controller.engine, 'native');
  assert.equal(controller.active, true);
  assert.equal(controller.paused, false);
  assert.equal(controller.rate, 1.25);
  assert.equal(controller.voiceId, 'Adam bựa');
  assert.equal(controller.voiceName, 'Adam bựa');

  const paused = await controller.pause();
  assert.equal(paused.changed, true, 'the first pause changes the state');
  assert.equal(paused.state, PLAYBACK_STATES.PAUSED);
  assert.equal(controller.state, 'paused');
  assert.equal(controller.paused, true);
  assert.equal(calls.suspend, 1, 'native pause must suspend through the audio adapter');
  assert.equal(calls.pauseSpeech, 0, 'native pause must not touch speechSynthesis');

  const pausedAgain = await controller.pause();
  assert.equal(pausedAgain.changed, false, 'pause is idempotent');
  assert.equal(pausedAgain.state, PLAYBACK_STATES.PAUSED);
  assert.equal(calls.suspend, 1, 'an idempotent pause must not suspend twice');

  const resumed = await controller.resume();
  assert.equal(resumed.changed, true, 'the first resume changes the state');
  assert.equal(resumed.state, PLAYBACK_STATES.PLAYING);
  assert.equal(controller.state, 'playing');
  assert.equal(controller.paused, false);
  assert.equal(calls.resume, 1, 'native resume must resume through the audio adapter');
  assert.equal(calls.resumeSpeech, 0, 'native resume must not touch speechSynthesis');

  const resumedAgain = await controller.resume();
  assert.equal(resumedAgain.changed, false, 'resume is idempotent');
  assert.equal(calls.resume, 1, 'an idempotent resume must not resume twice');

  const stopped = controller.stop();
  assert.equal(stopped.changed, true);
  assert.equal(controller.state, PLAYBACK_STATES.IDLE);
  assert.equal(controller.engine, null);
  assert.equal(controller.active, false);
  assert.equal(controller.voiceId, '');
  assert.equal(controller.voiceName, '');

  const stoppedAgain = controller.stop();
  assert.equal(stoppedAgain.changed, false, 'stop is idempotent');
  assert.equal(controller.state, PLAYBACK_STATES.IDLE);
  assert.equal(controller.engine, null);
});

test('PlaybackController (system): pause/resume call the speech adapters and unknown engines fall back to system', async () => {
  const { controller, calls } = makeController();

  controller.start('system', { rate: 1, voiceId: '', voiceName: 'Linh' });
  assert.equal(controller.state, PLAYBACK_STATES.PLAYING);
  assert.equal(controller.engine, 'system');

  const paused = await controller.pause();
  assert.equal(paused.changed, true);
  assert.equal(controller.state, PLAYBACK_STATES.PAUSED);
  assert.equal(calls.pauseSpeech, 1, 'system pause must call pauseSpeech');
  assert.equal(calls.suspend, 0, 'system pause must not suspend the AudioContext');

  const pausedAgain = await controller.pause();
  assert.equal(pausedAgain.changed, false, 'pause is idempotent');
  assert.equal(calls.pauseSpeech, 1);

  const resumed = await controller.resume();
  assert.equal(resumed.changed, true);
  assert.equal(controller.state, PLAYBACK_STATES.PLAYING);
  assert.equal(calls.resumeSpeech, 1, 'system resume must call resumeSpeech');
  assert.equal(calls.resume, 0, 'system resume must not resume the AudioContext');

  const resumedAgain = await controller.resume();
  assert.equal(resumedAgain.changed, false, 'resume is idempotent');
  assert.equal(calls.resumeSpeech, 1);

  controller.stop();
  assert.equal(controller.state, PLAYBACK_STATES.IDLE);
  assert.equal(controller.engine, null);

  controller.start('piper', { rate: 1 });
  assert.equal(controller.engine, 'system', 'unknown engines fall back to the OS voice');
  assert.equal(controller.state, PLAYBACK_STATES.PLAYING);
});

test('PlaybackController: pause/resume before start or after stop are no-ops', async () => {
  const { controller, calls } = makeController();

  assert.equal((await controller.pause()).changed, false);
  assert.equal((await controller.resume()).changed, false);
  assert.equal(calls.suspend, 0);
  assert.equal(calls.resume, 0);
  assert.equal(calls.pauseSpeech, 0);
  assert.equal(calls.resumeSpeech, 0);

  controller.start('native');
  controller.stop();
  assert.equal((await controller.pause()).changed, false);
  assert.equal((await controller.resume()).changed, false);
  assert.equal(calls.suspend, 0);
  assert.equal(calls.resume, 0);
});

test('PlaybackController.update reports and stores rate/voice changes; invalid rates keep the current rate', () => {
  const { controller } = makeController();
  controller.start('native', { rate: 1, voiceId: 'A', voiceName: 'Alpha' });

  assert.deepEqual(
    controller.update({ rate: 1, voiceId: 'A', voiceName: 'Alpha' }),
    { rateChanged: false, voiceChanged: false },
    'unchanged values must report no change',
  );
  assert.deepEqual(controller.update({}), { rateChanged: false, voiceChanged: false });

  const changed = controller.update({ rate: 1.5, voiceId: 'B', voiceName: 'Beta' });
  assert.deepEqual(changed, { rateChanged: true, voiceChanged: true });
  assert.equal(controller.rate, 1.5);
  assert.equal(controller.voiceId, 'B');
  assert.equal(controller.voiceName, 'Beta');

  assert.deepEqual(controller.update({ rate: 0.75 }), { rateChanged: true, voiceChanged: false });
  assert.equal(controller.rate, 0.75);

  const voiceOnly = controller.update({ voiceName: 'Gamma' });
  assert.deepEqual(voiceOnly, { rateChanged: false, voiceChanged: true });
  assert.equal(controller.voiceName, 'Gamma');

  const idOnly = controller.update({ voiceId: 'C' });
  assert.deepEqual(idOnly, { rateChanged: false, voiceChanged: true });
  assert.equal(controller.voiceId, 'C');

  for (const bad of [0, -1, Number.NaN, Infinity, 'abc', null]) {
    const result = controller.update({ rate: bad });
    assert.equal(result.rateChanged, false, `invalid rate ${String(bad)} must report no change`);
    assert.equal(controller.rate, 0.75, `invalid rate ${String(bad)} must keep the current rate`);
  }
});

test('PlaybackController.start falls back to rate 1 and empty voice for invalid settings', () => {
  const { controller } = makeController();

  for (const bad of [0, -2, Number.NaN, 'abc', null, undefined]) {
    controller.start('system', { rate: bad, voiceId: 42, voiceName: null });
    assert.equal(controller.rate, 1, `invalid rate ${String(bad)} must fall back to 1`);
    assert.equal(controller.voiceId, '', 'non-string voiceId must fall back to empty');
    assert.equal(controller.voiceName, '', 'non-string voiceName must fall back to empty');
  }

  controller.start('system', { rate: '1.5' });
  assert.equal(controller.rate, 1.5, 'numeric strings are coerced like the popup slider');
});

test('PlaybackController (native): a failed suspend leaves the state playing', async () => {
  const { controller, calls } = makeController({ suspendError: new Error('suspend failed') });
  controller.start('native');

  await assert.rejects(() => controller.pause(), /suspend failed/u);
  assert.equal(controller.state, PLAYBACK_STATES.PLAYING, 'a failed suspend must leave it playing');
  assert.equal(controller.paused, false);
  assert.equal(calls.suspend, 1);
  assert.equal(calls.resume, 0);
});

test('PlaybackController (native): a failed resume leaves the state paused', async () => {
  const { controller, calls } = makeController({ resumeError: new Error('resume failed') });
  controller.start('native');

  await controller.pause();
  assert.equal(controller.state, PLAYBACK_STATES.PAUSED);

  await assert.rejects(() => controller.resume(), /resume failed/u);
  assert.equal(controller.state, PLAYBACK_STATES.PAUSED, 'a failed resume must leave it paused');
  assert.equal(controller.paused, true);
  assert.equal(calls.resume, 1);
});

test('PlaybackController (system): throwing speech adapters are best-effort and the state still transitions', async () => {
  const { controller, calls } = makeController({
    pauseSpeechError: new Error('pause failed'),
    resumeSpeechError: new Error('resume failed'),
  });
  controller.start('system');

  const paused = await controller.pause();
  assert.equal(paused.changed, true);
  assert.equal(controller.state, PLAYBACK_STATES.PAUSED);
  assert.equal(calls.pauseSpeech, 1);

  const resumed = await controller.resume();
  assert.equal(resumed.changed, true);
  assert.equal(controller.state, PLAYBACK_STATES.PLAYING);
  assert.equal(calls.resumeSpeech, 1);
});

// ---------------------------------------------------------------------------
// SystemSpeaker (OS speechSynthesis fallback queue)
// ---------------------------------------------------------------------------

const VOICES = {
  Alpha: { name: 'Alpha', lang: 'vi-VN' },
  Beta: { name: 'Beta', lang: 'en-US' },
};

function makeSpeaker(overrides = {}) {
  const spoken = [];
  const calls = { speak: 0, cancel: 0, pause: 0, resume: 0 };
  const speechSynthesis = {
    speak: (utterance) => {
      calls.speak += 1;
      spoken.push(utterance);
    },
    cancel: () => {
      calls.cancel += 1;
    },
    pause: () => {
      calls.pause += 1;
    },
    resume: () => {
      calls.resume += 1;
    },
  };
  const events = { ended: 0, errors: [] };
  class FakeUtterance {
    constructor(text) {
      this.text = text;
      this.rate = 1;
      this.voice = null;
      this.lang = '';
      this.onend = null;
      this.onerror = null;
    }
  }
  const speaker = new SystemSpeaker({
    chunks: overrides.chunks ?? ['Một.', 'Hai.'],
    rate: overrides.rate,
    voiceName: overrides.voiceName,
    speechSynthesis,
    Utterance: FakeUtterance,
    pickVoice: (name) => VOICES[name] || null,
    defaultLang: 'vi-VN',
    onEnded: () => {
      events.ended += 1;
    },
    onError: (reason) => {
      events.errors.push(reason);
    },
  });
  return { speaker, speechSynthesis, spoken, calls, events };
}

test('SystemSpeaker speaks chunks in order with rate/voice/lang and fires onEnded once', () => {
  const { speaker, spoken, calls, events } = makeSpeaker({
    chunks: ['Một.', 'Hai.', 'Ba.'],
    rate: 1.25,
    voiceName: 'Alpha',
  });

  speaker.start();
  assert.equal(calls.cancel, 1, 'start clears any stale speechSynthesis queue');
  assert.equal(calls.resume, 1, 'start unpauses speechSynthesis left paused by an earlier read');
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, 'Một.');
  assert.equal(spoken[0].rate, 1.25, 'rate is applied to the utterance');
  assert.equal(spoken[0].voice, VOICES.Alpha, 'selected voice is applied to the utterance');
  assert.equal(spoken[0].lang, 'vi-VN', 'the voice language is applied to the utterance');
  assert.equal(speaker.speaking, true);
  assert.equal(speaker.index, 1);
  assert.equal(events.ended, 0);

  spoken[0].onend();
  assert.equal(spoken.length, 2);
  assert.equal(spoken[1].text, 'Hai.');
  assert.equal(spoken[1].rate, 1.25);
  assert.equal(spoken[1].voice, VOICES.Alpha);
  assert.equal(events.ended, 0, 'onEnded must not fire mid-queue');

  spoken[1].onend();
  assert.equal(spoken.length, 3);
  assert.equal(spoken[2].text, 'Ba.');
  assert.equal(events.ended, 0);

  spoken[2].onend();
  assert.equal(spoken.length, 3, 'no extra utterance after the last chunk');
  assert.equal(speaker.speaking, false);
  assert.equal(events.ended, 1, 'onEnded fires exactly once at the natural end');
  assert.equal(events.errors.length, 0);
});

test('SystemSpeaker falls back to defaultLang when no system voice matches', () => {
  const { speaker, spoken } = makeSpeaker({ chunks: ['Xin chào.'], voiceName: 'Missing' });

  speaker.start();
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].voice, null, 'no matching voice leaves utterance.voice unset');
  assert.equal(spoken[0].lang, 'vi-VN', 'the default language is used instead');
});

test('SystemSpeaker pause()/resume() continue the current utterance without re-speaking', () => {
  const { speaker, spoken, calls } = makeSpeaker({
    chunks: ['Một.', 'Hai.'],
    rate: 1,
    voiceName: 'Alpha',
  });

  speaker.start();
  const first = spoken[0];

  assert.equal(speaker.pause(), true);
  assert.equal(speaker.paused, true);
  assert.equal(calls.pause, 1, 'pause() calls speechSynthesis.pause()');
  assert.equal(speaker.pause(), false, 'pause is idempotent');
  assert.equal(calls.pause, 1, 'an idempotent pause must not call speechSynthesis.pause() twice');
  assert.equal(spoken.length, 1);

  assert.equal(speaker.resume(), true);
  assert.equal(speaker.paused, false);
  assert.equal(calls.resume, 2, 'resume() calls speechSynthesis.resume() (start also unpaused once)');
  assert.equal(speaker.resume(), false, 'resume is idempotent');
  assert.equal(calls.resume, 2, 'an idempotent resume must not call speechSynthesis.resume() twice');
  assert.equal(speaker.resume(), false);

  assert.equal(spoken.length, 1, 'pause/resume must not re-speak or advance chunks');
  assert.equal(spoken[0], first, 'the same utterance stays current');
});

test('SystemSpeaker: a chunk ending while paused waits for resume() before the next chunk', () => {
  const { speaker, spoken, events } = makeSpeaker({
    chunks: ['Một.', 'Hai.'],
    rate: 1,
    voiceName: 'Alpha',
  });

  speaker.start();
  assert.equal(spoken.length, 1);

  speaker.pause();
  spoken[0].onend(); // natural boundary while paused
  assert.equal(spoken.length, 1, 'the next chunk must not start while paused');
  assert.equal(speaker.speaking, false);
  assert.equal(speaker.index, 1, 'the boundary was consumed');
  assert.equal(events.ended, 0);

  speaker.resume();
  assert.equal(spoken.length, 2, 'resume() advances to the waiting chunk');
  assert.equal(spoken[1].text, 'Hai.');
  assert.equal(events.ended, 0);
});

test('SystemSpeaker: the final chunk ending while paused fires onEnded only on resume()', () => {
  const { speaker, spoken, events } = makeSpeaker({
    chunks: ['Một.'],
    rate: 1,
    voiceName: 'Alpha',
  });

  speaker.start();
  assert.equal(spoken.length, 1);
  speaker.pause();
  assert.equal(speaker.paused, true);

  // The final chunk's natural end lands while the queue is paused.
  spoken[0].onend();
  assert.equal(events.ended, 0, 'onEnded must not fire while paused at the final boundary');
  assert.equal(speaker.speaking, false);
  assert.equal(speaker.index, 1);
  assert.equal(spoken.length, 1, 'no utterance may be created at the final boundary');

  assert.equal(speaker.resume(), true);
  assert.equal(speaker.paused, false);
  assert.equal(events.ended, 1, 'resume() completes the queue and fires onEnded exactly once');
  assert.equal(spoken.length, 1, 'resume() must not speak an extra utterance');
  assert.equal(speaker.speaking, false);
});

test('SystemSpeaker stop() cancels and ignores late onend/onerror callbacks', () => {
  const { speaker, spoken, calls, events } = makeSpeaker({
    chunks: ['Một.', 'Hai.'],
    rate: 1,
    voiceName: 'Alpha',
  });

  speaker.start();
  const first = spoken[0];
  const lateEnd = first.onend;
  const lateError = first.onerror;

  speaker.stop();
  assert.equal(speaker.stopped, true);
  assert.equal(speaker.paused, false);
  assert.equal(calls.cancel, 2, 'start cancelled once and stop cancels again');
  assert.equal(calls.resume, 2, 'stop resumes speechSynthesis so it cannot stay stuck paused');

  speaker.stop();
  assert.equal(calls.cancel, 2, 'stop is idempotent');

  assert.doesNotThrow(() => lateEnd());
  assert.doesNotThrow(() => lateError({ error: 'synthesis-failed' }));
  assert.equal(spoken.length, 1, 'late callbacks must not start the next chunk');
  assert.equal(events.ended, 0, 'a late onend must not emit onEnded');
  assert.equal(events.errors.length, 0, 'a late onerror must not emit onError');
});

test('SystemSpeaker stop() while paused clears paused and blocks pause()/resume()', () => {
  const { speaker, spoken, calls } = makeSpeaker({
    chunks: ['Một.', 'Hai.'],
    rate: 1,
    voiceName: 'Alpha',
  });

  speaker.start();
  speaker.pause();
  const afterPause = { ...calls };
  assert.equal(speaker.paused, true);

  speaker.stop();
  assert.equal(speaker.paused, false, 'stop clears the paused flag');
  assert.equal(speaker.stopped, true);
  assert.equal(calls.pause, afterPause.pause, 'stop does not call speechSynthesis.pause()');
  assert.equal(calls.resume, afterPause.resume + 1, 'stop resumes speechSynthesis once');

  assert.equal(speaker.resume(), false, 'resume after stop is a no-op');
  assert.equal(speaker.pause(), false, 'pause after stop is a no-op');
  assert.equal(spoken.length, 1);
  assert.equal(calls.pause, afterPause.pause, 'rejected pause after stop must not touch speechSynthesis');
  assert.equal(calls.resume, afterPause.resume + 1, 'rejected resume after stop must not touch speechSynthesis');
});

test('SystemSpeaker update({rate, voiceName}) applies to the next utterance only', () => {
  const { speaker, spoken } = makeSpeaker({
    chunks: ['Một.', 'Hai.'],
    rate: 1,
    voiceName: 'Alpha',
  });

  speaker.start();
  const first = spoken[0];
  assert.equal(first.rate, 1);
  assert.equal(first.voice, VOICES.Alpha);
  assert.equal(first.lang, 'vi-VN');

  const changes = speaker.update({ rate: 1.5, voiceName: 'Beta' });
  assert.deepEqual(changes, { rateChanged: true, voiceChanged: true });
  assert.equal(speaker.rate, 1.5);
  assert.equal(speaker.voiceName, 'Beta');

  // The current utterance keeps what it started with and is not replayed.
  assert.equal(spoken.length, 1);
  assert.equal(first.rate, 1, 'the current utterance keeps its old rate');
  assert.equal(first.voice, VOICES.Alpha, 'the current utterance keeps its old voice');
  assert.equal(first.lang, 'vi-VN');

  first.onend();
  assert.equal(spoken.length, 2);
  assert.equal(spoken[1].text, 'Hai.');
  assert.equal(spoken[1].rate, 1.5, 'the next utterance uses the new rate');
  assert.equal(spoken[1].voice, VOICES.Beta, 'the next utterance uses the new voice');
  assert.equal(spoken[1].lang, 'en-US', 'the next utterance uses the new voice language');

  const same = speaker.update({ rate: 1.5, voiceName: 'Beta' });
  assert.deepEqual(same, { rateChanged: false, voiceChanged: false }, 'same-value update reports no change');

  const bad = speaker.update({ rate: 0, voiceName: 'Beta' });
  assert.deepEqual(bad, { rateChanged: false, voiceChanged: false }, 'invalid rate keeps the current rate');
  assert.equal(speaker.rate, 1.5);

  const voiceOnly = speaker.update({ voiceName: 'Alpha' });
  assert.deepEqual(voiceOnly, { rateChanged: false, voiceChanged: true });
  assert.equal(speaker.voiceName, 'Alpha');
  assert.equal(spoken.length, 2, 'update never speaks by itself');
});

test('SystemSpeaker ignores interrupted/canceled errors and surfaces real ones through onError', () => {
  const { speaker, spoken, events } = makeSpeaker({
    chunks: ['Một.', 'Hai.'],
    rate: 1,
    voiceName: 'Alpha',
  });

  speaker.start();
  const first = spoken[0];

  first.onerror({ error: 'interrupted' });
  first.onerror({ error: 'canceled' });
  assert.deepEqual(events.errors, [], 'interrupted/canceled are expected control noise');
  assert.equal(speaker.speaking, true, 'ignored errors leave the utterance active');
  assert.equal(spoken.length, 1, 'ignored errors must not advance the queue');

  first.onerror({ error: 'synthesis-failed' });
  assert.deepEqual(events.errors, ['synthesis-failed'], 'other errors go to onError');
  assert.equal(speaker.speaking, false);
  assert.equal(events.ended, 0, 'an error does not count as a natural end');
  assert.equal(spoken.length, 1, 'a failed utterance does not silently skip to the next chunk');
});

test('SystemSpeaker reports an unknown error reason when the error event has none', () => {
  const { speaker, spoken, events } = makeSpeaker({
    chunks: ['Một.', 'Hai.'],
    rate: 1,
    voiceName: 'Alpha',
  });

  speaker.start();
  spoken[0].onerror();
  assert.deepEqual(events.errors, ['unknown']);
  assert.equal(spoken.length, 1);
  assert.equal(events.ended, 0);
});
