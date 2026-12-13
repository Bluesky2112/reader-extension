// Unit tests for lib/piper/cache.js - filename conventions.
//
// `fileName` is pure (navigator/OPFS are only touched by the async helpers), so
// it can be imported and exercised in Node without a browser.

import test from 'node:test';
import assert from 'node:assert/strict';

import { fileName } from '../lib/piper/cache.js';

const ID = 'vi_VN-vais1000-medium';

test('fileName: model and config names append .onnx exactly once', () => {
  assert.equal(fileName(ID), `${ID}.onnx`, "'' (model) must be <id>.onnx");
  assert.equal(fileName(ID, ''), `${ID}.onnx`, 'explicit empty ext must be <id>.onnx');
  assert.equal(fileName(ID, '.json'), `${ID}.onnx.json`, "'.json' (config) must be <id>.onnx.json");
});

test('fileName: never produces .onnx.onnx', () => {
  for (const ext of ['', '.json']) {
    const name = fileName(ID, ext);
    assert.ok(!name.includes('.onnx.onnx'), `fileName(${JSON.stringify(ext)}) duplicated .onnx: ${name}`);
  }
});
