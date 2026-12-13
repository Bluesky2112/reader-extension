// Piper phoneme -> model id mapping.
//
// `piper_phonemize` prints both `phonemes` and `phoneme_ids`, but the ids come
// from a fixed internal symbol table. They are only valid for the voice that
// table matches: for a voice with a smaller table (for example one without
// Vietnamese tone digits) ONNX Runtime aborts with
// "indices element out of data bounds" on the embedding Gather.
//
// Phonemes are the stable representation. Every Piper voice ships its own
// `phoneme_id_map` inside `<voice>.onnx.json`, and this is the same mapping
// Piper's own runtime applies: BOS, PAD, then every phoneme's ids followed by
// PAD, then EOS. Symbols the voice does not know are skipped.
//
// The output was verified to match piper_phonemize's own `phoneme_ids`
// byte-for-byte for a voice whose table covers every phoneme.

export const BOS_ID = 1;
export const EOS_ID = 2;
export const PAD_ID = 0;

/** Piper spells the boundary symbols in `phoneme_id_map`; fall back to the defaults. */
function symbolId(map, symbol, fallback) {
  const entry = map?.[symbol];
  return Array.isArray(entry) && entry.length ? entry[0] : fallback;
}

/**
 * @param {string[]} phonemes phonemes as printed by piper_phonemize
 * @param {Record<string, number[]>} phonemeIdMap the voice's `phoneme_id_map`
 * @returns {number[]} model input ids, or [] when nothing could be mapped
 */
export function phonemesToIds(phonemes, phonemeIdMap) {
  const map = phonemeIdMap || {};
  // Take BOS/EOS/PAD from the voice's own table so a voice that numbers them
  // differently still works; the shipped voice matches the defaults.
  const bos = symbolId(map, '^', BOS_ID);
  const eos = symbolId(map, '$', EOS_ID);
  const pad = symbolId(map, '_', PAD_ID);

  const ids = [bos, pad];
  let mapped = 0;

  for (const phoneme of phonemes || []) {
    const entry = map[phoneme];
    if (!entry || !entry.length) continue;
    for (const id of entry) ids.push(id);
    ids.push(pad);
    mapped += 1;
  }

  if (!mapped) return [];
  ids.push(eos);
  return ids;
}
