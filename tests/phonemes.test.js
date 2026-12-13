import test from 'node:test';
import assert from 'node:assert/strict';

import { phonemesToIds } from '../lib/piper/phonemes.js';

test('phonemesToIds emits BOS, PAD, mapped phonemes and EOS', () => {
  // Independent reading of the convention: BOS(1), PAD(0), then each known
  // phoneme's ids followed by PAD(0), then EOS(2); 'x' is unknown so skipped.
  const ids = phonemesToIds(['a', 'x', 'b'], { a: [13], b: [14] });
  assert.deepEqual(ids, [1, 0, 13, 0, 14, 0, 2]);
});

test('phonemesToIds returns [] when nothing can be mapped', () => {
  assert.deepEqual(phonemesToIds([], {}), []);
  assert.deepEqual(phonemesToIds(['x', 'y'], { a: [13] }), []);
  assert.deepEqual(phonemesToIds(['x'], undefined), []);
});

test('phonemesToIds preserves multi-id entries and pads after all of them', () => {
  assert.deepEqual(phonemesToIds(['a'], { a: [13, 27] }), [1, 0, 13, 27, 0, 2]);
});

test('phonemesToIds drops a Vietnamese tone the voice does not know', () => {
  // VIVOS-style map without tone digits: '2' cannot be embedded.
  const ids = phonemesToIds(['a', '2'], { a: [13] });
  assert.deepEqual(ids, [1, 0, 13, 0, 2]);
});

test('phonemesToIds keeps a Vietnamese tone when the voice map has it', () => {
  const ids = phonemesToIds(['a', '2'], { a: [13], 2: [132] });
  assert.deepEqual(ids, [1, 0, 13, 0, 132, 0, 2]);
});

test('phonemesToIds takes BOS/PAD/EOS from the voice map when it defines them', () => {
  // Piper spells the boundary symbols '^' (BOS), '_' (PAD), '$' (EOS). A voice
  // that numbers them differently must be honoured.
  const ids = phonemesToIds(['a'], { a: [13], '^': [7], _: [8], $: [9] });
  assert.deepEqual(ids, [7, 8, 13, 8, 9]);
});

test('phonemesToIds uses the first id of a multi-id boundary entry', () => {
  const ids = phonemesToIds(['a'], { a: [13], '^': [7, 70], _: [8, 80], $: [9, 90] });
  assert.deepEqual(ids, [7, 8, 13, 8, 9]);
});

test('phonemesToIds falls back to 1/0/2 when boundary symbols are absent', () => {
  assert.deepEqual(phonemesToIds(['a'], { a: [13] }), [1, 0, 13, 0, 2]);
  assert.deepEqual(phonemesToIds(['a', 'b'], { a: [13], b: [14] }), [1, 0, 13, 0, 14, 0, 2]);
});

