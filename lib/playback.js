// Gapless playback queue for synthesised PCM chunks.
//
// Kept dependency-free and injectable so the scheduling logic can be unit
// tested in Node with fake audio nodes (no browser required).

/**
 * @typedef {object} SpeechPlayerOptions
 * @property {(pcm: Float32Array, sampleRate: number) => any} createBuffer
 * @property {(buffer: any) => any} createSource
 * @property {() => number} [now]      current audio clock in seconds
 * @property {() => void} [onDrained]  called when the last queued chunk finished
 * @property {number} [gap]            silence between chunks in seconds
 * @property {number} [lead]           minimum lead time before the first chunk
 * @property {() => any} [suspendAudio] freeze the audio clock/queue (e.g. AudioContext.suspend)
 * @property {() => any} [resumeAudio]  unfreeze the audio clock/queue (e.g. AudioContext.resume)
 */

export class SpeechPlayer {
  constructor(options) {
    if (typeof options?.createBuffer !== 'function' || typeof options?.createSource !== 'function') {
      throw new TypeError('SpeechPlayer needs createBuffer and createSource');
    }
    this._createBuffer = options.createBuffer;
    this._createSource = options.createSource;
    this._now = options.now || (() => 0);
    this._onDrained = options.onDrained || null;
    this._gap = Number.isFinite(options.gap) ? options.gap : 0.03;
    this._lead = Number.isFinite(options.lead) ? options.lead : 0.05;
    this._suspendAudio = typeof options.suspendAudio === 'function' ? options.suspendAudio : null;
    this._resumeAudio = typeof options.resumeAudio === 'function' ? options.resumeAudio : null;

    this._tail = 0;
    this._pending = 0;
    this._sources = new Set();
    this._stopped = false;
    this._paused = false;
  }

  get pending() {
    return this._pending;
  }

  get stopped() {
    return this._stopped;
  }

  get paused() {
    return this._paused;
  }

  /**
   * Freeze playback in place (native AudioContext suspend). Already scheduled
   * sources and the audio clock keep their positions; a resume continues from
   * the exact same point instead of replaying from the start.
   */
  async pause() {
    if (this._stopped || this._paused) return false;
    if (this._suspendAudio) await this._suspendAudio();
    if (this._stopped) return false;
    this._paused = true;
    return true;
  }

  /** Unfreeze a paused player and continue at the saved position. */
  async resume() {
    if (this._stopped || !this._paused) return false;
    if (this._resumeAudio) await this._resumeAudio();
    if (this._stopped) return false;
    this._paused = false;
    return true;
  }

  /**
   * Schedule one chunk after the previously scheduled audio.
   *
   * `rate` (default 1.0) is applied with `AudioBufferSourceNode.playbackRate`,
   * which is the only way to change speed on a decoded AudioBuffer: it also
   * shifts pitch slightly (see docs/why-vieneu.md). The queue's own timing must
   * use the *scaled* duration, otherwise the next chunk would be scheduled
   * before the current one finishes.
   */
  push(pcm, sampleRate, rate = 1.0) {
    if (this._stopped) return null;
    const speed = Number.isFinite(Number(rate)) && Number(rate) > 0 ? Number(rate) : 1;
    const buffer = this._createBuffer(pcm, sampleRate);
    const source = this._createSource(buffer);
    const duration = (Number(buffer?.duration) || 0) / speed;
    const startAt = Math.max(this._now() + this._lead, this._tail);
    this._tail = startAt + duration + this._gap;

    this._pending += 1;
    this._sources.add(source);

    source.onended = () => {
      this._sources.delete(source);
      this._pending = Math.max(0, this._pending - 1);
      if (this._pending === 0 && !this._stopped) this._onDrained?.();
    };

    try {
      if (speed !== 1 && source.playbackRate) source.playbackRate.value = speed;
      source.start(startAt);
    } catch (error) {
      // A failed start must not leave the queue permanently "busy".
      source.onended = null;
      this._sources.delete(source);
      this._pending = Math.max(0, this._pending - 1);
      throw error;
    }
    return source;
  }

  /** Stop everything immediately. The player is not reusable after this. */
  stop() {
    this._stopped = true;
    this._paused = false;
    for (const source of this._sources) {
      try {
        source.onended = null;
        source.stop();
      } catch {
        // already stopped
      }
    }
    this._sources.clear();
    this._pending = 0;
  }
}

// ---------------------------------------------------------------------------
// Playback state machine (pause / resume / stop / live rate & voice)
// ---------------------------------------------------------------------------

/** States shared by the native and OS-voice engines. `idle` means nothing is active. */
export const PLAYBACK_STATES = Object.freeze({
  IDLE: 'idle',
  PLAYING: 'playing',
  PAUSED: 'paused',
});

const normaliseRate = (rate, fallback = 1) => {
  const value = Number(rate);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/**
 * Engine-agnostic playback state machine.
 *
 * The audio effects are injected so both engines share one tested transition
 * table and Node tests can run without a browser:
 * - `native`: pause/resume suspend/resume the AudioContext. The queue and the
 *   audio clock freeze in place, so resume continues at the exact position.
 * - `system`: pause/resume call `speechSynthesis.pause()/resume()` which keep
 *   the current utterance and its position.
 *
 * `update()` records new rate/voice settings and reports what changed; each
 * engine applies them according to its own policy (see offscreen.js / README):
 * native rate applies to the next decoded sentence/frame, native voice to the
 * next read (the host job owns one voice_id), system rate/voice to the next
 * utterance.
 */
export class PlaybackController {
  constructor(options = {}) {
    this._suspendAudio = typeof options.suspendAudio === 'function' ? options.suspendAudio : null;
    this._resumeAudio = typeof options.resumeAudio === 'function' ? options.resumeAudio : null;
    this._pauseSpeech = typeof options.pauseSpeech === 'function' ? options.pauseSpeech : null;
    this._resumeSpeech = typeof options.resumeSpeech === 'function' ? options.resumeSpeech : null;
    this._state = PLAYBACK_STATES.IDLE;
    this._engine = null;
    this._rate = 1;
    this._voiceId = '';
    this._voiceName = '';
  }

  get state() {
    return this._state;
  }

  get engine() {
    return this._engine;
  }

  get active() {
    return this._state !== PLAYBACK_STATES.IDLE;
  }

  get paused() {
    return this._state === PLAYBACK_STATES.PAUSED;
  }

  get rate() {
    return this._rate;
  }

  get voiceId() {
    return this._voiceId;
  }

  get voiceName() {
    return this._voiceName;
  }

  snapshot() {
    return {
      state: this._state,
      engine: this._engine,
      rate: this._rate,
      voiceId: this._voiceId,
      voiceName: this._voiceName,
    };
  }

  /** Start a new session; any previous state is replaced. */
  start(engine, settings = {}) {
    this._engine = engine === 'native' ? 'native' : 'system';
    this._rate = normaliseRate(settings.rate, 1);
    this._voiceId = typeof settings.voiceId === 'string' ? settings.voiceId : '';
    this._voiceName = typeof settings.voiceName === 'string' ? settings.voiceName : '';
    this._state = PLAYBACK_STATES.PLAYING;
    return this.snapshot();
  }

  /** Pause an active session. Idempotent; adapter errors leave it playing. */
  async pause() {
    if (this._state !== PLAYBACK_STATES.PLAYING) return { changed: false, ...this.snapshot() };
    if (this._engine === 'native') {
      if (this._suspendAudio) await this._suspendAudio();
    } else if (this._pauseSpeech) {
      try {
        this._pauseSpeech();
      } catch {
        // pausing speech is best-effort; the state still records the pause
      }
    }
    this._state = PLAYBACK_STATES.PAUSED;
    return { changed: true, ...this.snapshot() };
  }

  /** Resume a paused session at the saved position. Idempotent. */
  async resume() {
    if (this._state !== PLAYBACK_STATES.PAUSED) return { changed: false, ...this.snapshot() };
    if (this._engine === 'native') {
      if (this._resumeAudio) await this._resumeAudio();
    } else if (this._resumeSpeech) {
      try {
        this._resumeSpeech();
      } catch {
        // best effort as above
      }
    }
    this._state = PLAYBACK_STATES.PLAYING;
    return { changed: true, ...this.snapshot() };
  }

  /** Stop and clear session metadata. Cleanup of audio/speech is the caller's job. */
  stop() {
    const changed = this._state !== PLAYBACK_STATES.IDLE;
    this._state = PLAYBACK_STATES.IDLE;
    this._engine = null;
    this._voiceId = '';
    this._voiceName = '';
    return { changed, ...this.snapshot() };
  }

  /** Apply a live settings change; returns which fields actually changed. */
  update(settings = {}) {
    const changes = { rateChanged: false, voiceChanged: false };
    if (settings.rate !== undefined) {
      const next = normaliseRate(settings.rate, this._rate);
      if (next !== this._rate) {
        this._rate = next;
        changes.rateChanged = true;
      }
    }
    if (settings.voiceId !== undefined) {
      const next = typeof settings.voiceId === 'string' ? settings.voiceId : '';
      if (next !== this._voiceId) {
        this._voiceId = next;
        changes.voiceChanged = true;
      }
    }
    if (settings.voiceName !== undefined) {
      const next = typeof settings.voiceName === 'string' ? settings.voiceName : '';
      if (next !== this._voiceName) {
        this._voiceName = next;
        changes.voiceChanged = true;
      }
    }
    return changes;
  }
}

// ---------------------------------------------------------------------------
// OS voice queue (speechSynthesis fallback)
// ---------------------------------------------------------------------------

/**
 * Speaks pre-chunked text with the operating-system speechSynthesis API.
 *
 * - `pause()` / `resume()` keep the current utterance and its position; the
 *   browser's `speechSynthesis.pause()/resume()` does the actual freezing.
 * - `stop()` cancels and invalidates every utterance callback, so a late
 *   `onend`/`onerror` can never start the next sentence.
 * - `update({rate, voiceName})` changes the settings used by the *next*
 *   utterance. The current sentence is not interrupted or replayed.
 *
 * Everything browser-specific is injected so the queue is unit-testable in
 * Node with fake speechSynthesis/utterance objects.
 */
export class SystemSpeaker {
  constructor(options = {}) {
    this._chunks = Array.isArray(options.chunks) ? options.chunks : [];
    this._rate = normaliseRate(options.rate, 1);
    this._voiceName = typeof options.voiceName === 'string' ? options.voiceName : '';
    this._speech = options.speechSynthesis || null;
    this._Utterance = options.Utterance || null;
    this._pickVoice = typeof options.pickVoice === 'function' ? options.pickVoice : () => null;
    this._defaultLang = options.defaultLang || '';
    this._onEnded = typeof options.onEnded === 'function' ? options.onEnded : null;
    this._onError = typeof options.onError === 'function' ? options.onError : null;
    this._paused = false;
    this._stopped = false;
    this._speaking = false;
    this._utterance = null;
    this._index = 0;
    this._seq = 0;
  }

  get paused() {
    return this._paused;
  }

  get stopped() {
    return this._stopped;
  }

  get speaking() {
    return this._speaking;
  }

  get index() {
    return this._index;
  }

  get rate() {
    return this._rate;
  }

  get voiceName() {
    return this._voiceName;
  }

  start() {
    if (this._stopped) return;
    try {
      this._speech?.cancel?.();
    } catch {
      // ignore
    }
    // A previous read may have left speechSynthesis in a paused state.
    try {
      this._speech?.resume?.();
    } catch {
      // ignore
    }
    this._speakNext();
  }

  pause() {
    if (this._stopped || this._paused) return false;
    this._paused = true;
    try {
      this._speech?.pause?.();
    } catch {
      // best effort
    }
    return true;
  }

  resume() {
    if (this._stopped || !this._paused) return false;
    this._paused = false;
    try {
      this._speech?.resume?.();
    } catch {
      // best effort
    }
    // If the current utterance ended at a chunk boundary (or the final chunk)
    // while paused, the queue is waiting for this resume to advance/finish.
    if (!this._speaking) this._speakNext();
    return true;
  }

  update(settings = {}) {
    const changes = { rateChanged: false, voiceChanged: false };
    if (settings.rate !== undefined) {
      const next = normaliseRate(settings.rate, this._rate);
      if (next !== this._rate) {
        this._rate = next;
        changes.rateChanged = true;
      }
    }
    if (settings.voiceName !== undefined) {
      const next = typeof settings.voiceName === 'string' ? settings.voiceName : '';
      if (next !== this._voiceName) {
        this._voiceName = next;
        changes.voiceChanged = true;
      }
    }
    return changes;
  }

  stop() {
    if (this._stopped) return;
    this._stopped = true;
    this._paused = false;
    this._speaking = false;
    this._seq += 1;
    this._utterance = null;
    try {
      this._speech?.cancel?.();
    } catch {
      // ignore
    }
    // cancel() while paused can leave speechSynthesis paused on some engines.
    try {
      this._speech?.resume?.();
    } catch {
      // ignore
    }
  }

  _speakNext() {
    if (this._stopped || this._paused) return;
    if (this._index >= this._chunks.length) {
      this._speaking = false;
      this._utterance = null;
      this._onEnded?.();
      return;
    }

    const chunk = this._chunks[this._index];
    this._index += 1;
    const seq = (this._seq += 1);
    let utterance;
    try {
      if (typeof this._Utterance !== 'function') throw new TypeError('missing SpeechSynthesisUtterance');
      utterance = new this._Utterance(chunk);
    } catch (error) {
      this._fail(error);
      return;
    }

    utterance.rate = this._rate;
    const voice = this._pickVoice(this._voiceName);
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    } else {
      utterance.lang = this._defaultLang;
    }

    const isCurrent = () => !this._stopped && seq === this._seq;
    utterance.onend = () => {
      if (!isCurrent()) return;
      this._speaking = false;
      this._utterance = null;
      if (this._paused) return; // resume() will advance the queue
      this._speakNext();
    };
    utterance.onerror = (event) => {
      if (!isCurrent()) return;
      const reason = event?.error || '';
      if (reason === 'interrupted' || reason === 'canceled') return;
      this._speaking = false;
      this._utterance = null;
      this._onError?.(reason || 'unknown');
    };

    this._speaking = true;
    this._utterance = utterance;
    try {
      this._speech?.speak?.(utterance);
    } catch (error) {
      this._fail(error);
    }
  }

  _fail(error) {
    this._speaking = false;
    this._utterance = null;
    this._onError?.(String(error?.message || error));
  }
}
