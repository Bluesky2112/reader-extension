// Unit tests for lib/playback.js - the gapless scheduling queue.
//
// The player takes injectable audio factories, so it can be exercised in Node
// with fake buffers/sources and a mutable clock. No browser, no AudioContext.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SpeechPlayer } from '../lib/playback.js';

// ---------------------------------------------------------------------------
// fakes / helpers
// ---------------------------------------------------------------------------

function makeSource() {
  return {
    onended: null,
    startAt: null,
    started: 0,
    stopped: 0,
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
