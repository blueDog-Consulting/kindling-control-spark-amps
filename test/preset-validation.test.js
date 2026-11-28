// Imported presets are checked before they can reach the amp, and the preset writer never
// produces a corrupt upload from a sparse parameter array.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { presetWriter, parsePreset, presetFromJson, presetToJson, validatePreset } from '../src/spark/messages.js';
import { blankPreset } from '../src/spark/effects.js';

const base = () => ({ ...blankPreset('Test'), uuid: 'U-1' });

test('presetWriter fills holes in sparse parameter arrays instead of writing a corrupt preset', () => {
  const p = base();
  p.pedals[0].params = [];
  p.pedals[0].params[2] = 0.5; // indexes 0 and 1 missing, as parsePreset can produce
  const back = parsePreset(presetWriter(p).toBytes());
  assert.equal(back.checksumOk, true);
  assert.deepEqual(back.pedals[0].params, [0, 0, 0.5]);
  assert.deepEqual(back.pedals.map((f) => f.name), p.pedals.map((f) => f.name));
});

test('validatePreset accepts an exported preset unchanged', () => {
  const p = base();
  const v = validatePreset(presetFromJson(JSON.parse(JSON.stringify(presetToJson(p)))));
  assert.equal(v.name, 'Test');
  assert.deepEqual(v.pedals, p.pedals);
  assert.equal(v.bpm, 120);
});

test('validatePreset rejects what the amp or the wire format cannot take', () => {
  const json = () => JSON.parse(JSON.stringify(presetToJson(base())));
  const fails = (edit, re) => {
    const j = json();
    edit(j);
    assert.throws(() => validatePreset(presetFromJson(j)), re);
  };
  fails((j) => (j.Pedals = []), /no effects/);
  fails((j) => delete j.Pedals, /no effects/);
  fails((j) => (j.Pedals = Array(16).fill(j.Pedals[0])), /too many effects/);
  fails((j) => delete j.Pedals[0].Parameters, /no parameters/);
  fails((j) => (j.Pedals[0].Parameters = Array(16).fill(0.5)), /too many parameters/);
  fails((j) => (j.Pedals[3].Parameters[0] = 'abc'), /isn't a number/);
  fails((j) => (j.Pedals[3].Parameters[0] = 2), /outside 0 to 1/);
  fails((j) => (j.Pedals[3].Parameters[0] = -0.1), /outside 0 to 1/);
  fails((j) => (j.Pedals[1].Name = ''), /no name/);
  fails((j) => (j.Pedals[1].Name = 7), /no name/);
  fails((j) => (j.Pedals[1].Name = 'x'.repeat(32)), /longer than 31 bytes/);
  fails((j) => (j.Name = 5), /name must be text/);
  fails((j) => (j.Description = 'd'.repeat(256)), /description is too long/);
  fails((j) => (j.Description = '’'.repeat(86)), /description is too long/); // 258 UTF-8 bytes
});

test('validatePreset fills defaults and tolerates numeric strings and a bad BPM', () => {
  const j = JSON.parse(JSON.stringify(presetToJson(base())));
  delete j.Name;
  j.Pedals[3].Parameters[0] = '0.25';
  j.BPM = 'fast';
  const v = validatePreset(presetFromJson(j));
  assert.equal(v.name, 'Untitled');
  assert.equal(v.pedals[3].params[0], 0.25);
  assert.equal(v.bpm, 120);
  // and the result encodes cleanly
  assert.equal(parsePreset(presetWriter(v).toBytes()).checksumOk, true);
});

test('presetFromJson no longer throws on a block without Parameters (validatePreset reports it)', () => {
  const p = presetFromJson({ Pedals: [{ Name: 'Twin' }] });
  assert.equal(p.pedals[0].params, undefined);
});
