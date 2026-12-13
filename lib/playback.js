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

    this._tail = 0;
    this._pending = 0;
    this._sources = new Set();
    this._stopped = false;
  }

  get pending() {
    return this._pending;
  }

  get stopped() {
    return this._stopped;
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
