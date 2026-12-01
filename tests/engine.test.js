import test from 'node:test';
import assert from 'node:assert/strict';
import { PixelOptimizer, rgbaToOklab } from '../src/engine.js';

function image(count, seed = 2, alpha = false) {
  let state = seed;
  const pixels = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < 3; c++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      pixels[i * 4 + c] = state >>> 24;
    }
    pixels[i * 4 + 3] = alpha ? i % 256 : 255;
  }
  return pixels;
}

function reverse(pixels) {
  const output = pixels.slice();
  for (let i = 0; i < pixels.length / 4; i++) output.set(pixels.subarray(i * 4, i * 4 + 4), pixels.length - i * 4 - 4);
  return output;
}

function bag(pixels) {
  const items = [];
  for (let i = 0; i < pixels.length; i += 4) items.push(Array.from(pixels.subarray(i, i + 4)).join(','));
  return items.sort();
}

function objective(pixels, target) {
  const sourceFeatures = rgbaToOklab(pixels);
  const targetFeatures = rgbaToOklab(target);
  let total = 0;
  for (let i = 0; i < pixels.length; i++) total += (sourceFeatures[i] - targetFeatures[i]) ** 2;
  return total / (pixels.length / 4) * 10000;
}

function finish(optimizer, budget = 2048) {
  let guard = 0;
  while (!optimizer.done) {
    optimizer.step(budget);
    if (++guard > 100000) throw new Error('Optimizer did not terminate.');
  }
  return optimizer;
}

test('every observable step preserves all RGBA tuples and never increases exact error', () => {
  const source = image(35, 7, true);
  const target = image(35, 88, true);
  const optimizer = new PixelOptimizer({ source, target, width: 7, height: 5, quality: 'fast' });
  const expected = bag(source);
  let previous = optimizer.initialError;
  while (!optimizer.done) {
    const stats = optimizer.step(1);
    const output = optimizer.render();
    assert.deepEqual(bag(output), expected);
    assert.equal(new Set(optimizer.permutation).size, 35);
    const actual = objective(output, target);
    assert.ok(actual <= previous + 1e-8, `${actual} increased from ${previous}`);
    assert.ok(Math.abs(actual - stats.error) < 1e-8);
    assert.ok(stats.progress >= 0 && stats.progress <= 1);
    assert.ok(stats.trial);
    assert.ok(stats.trial.after <= stats.trial.before + 1e-8 || !stats.trial.accepted);
    previous = actual;
  }
});

test('small-image Hungarian plan attains independently brute-forced global optimum', () => {
  const source = image(7, 94);
  const target = image(7, 17);
  const optimizer = finish(new PixelOptimizer({ source, target, width: 7, height: 1, quality: 'fast' }));
  let minimum = Infinity;
  const arrangement = source.slice();
  function enumerate(position, remaining) {
    if (!remaining.length) { minimum = Math.min(minimum, objective(arrangement, target)); return; }
    for (let i = 0; i < remaining.length; i++) {
      arrangement.set(source.subarray(remaining[i] * 4, remaining[i] * 4 + 4), position * 4);
      enumerate(position + 1, remaining.filter((_, j) => j !== i));
    }
  }
  enumerate(0, [0, 1, 2, 3, 4, 5, 6]);
  assert.ok(Math.abs(optimizer.stats().error - minimum) < 1e-8);
});

test('a shuffled identical palette reconstructs the target exactly', () => {
  const source = image(256, 23);
  const target = reverse(source);
  const optimizer = finish(new PixelOptimizer({ source, target, width: 16, height: 16 }));
  assert.deepEqual(optimizer.render(), target);
  assert.ok(optimizer.stats().error < 1e-8);
});

test('source equals target, one pixel, and a uniform source stop without needless work', () => {
  const source = image(64);
  const same = new PixelOptimizer({ source, target: source, width: 8, height: 8 });
  assert.equal(same.done, true);
  assert.equal(same.stats().error, 0);
  assert.equal(same.stats().progress, 1);
  assert.deepEqual(same.render(), source);
  const one = new PixelOptimizer({ source: image(1), target: image(1, 3), width: 1, height: 1 });
  assert.equal(one.done, true);
  const uniform = new Uint8ClampedArray(80).fill(120);
  const flat = new PixelOptimizer({ source: uniform, target: image(20), width: 4, height: 5 });
  assert.equal(flat.done, true);
  assert.deepEqual(flat.render(), uniform);
});

test('deterministic output is independent of step batching', () => {
  const input = { source: image(143, 53), target: image(143, 14), width: 13, height: 11, seed: 0, quality: 'fast' };
  const a = finish(new PixelOptimizer(input), 1);
  const b = finish(new PixelOptimizer(input), 500);
  assert.deepEqual(a.permutation, b.permutation);
  assert.deepEqual(a.stats(), b.stats());
});

test('larger-image transport materially reduces perceptual error, and deeper quality retains improvements', () => {
  const input = { source: image(1024, 91), target: image(1024, 57), width: 32, height: 32, seed: 42 };
  const fast = finish(new PixelOptimizer({ ...input, quality: 'fast' }));
  const balanced = finish(new PixelOptimizer({ ...input, quality: 'balanced' }));
  const deep = finish(new PixelOptimizer({ ...input, quality: 'deep' }));
  assert.ok(fast.stats().error < fast.initialError * 0.12);
  assert.ok(balanced.stats().error <= fast.stats().error + 1e-9);
  assert.ok(deep.stats().error <= balanced.stats().error + 1e-9);
});

test('caller-owned arrays are not mutated and rendered buffers are independent', () => {
  const source = image(64);
  const original = source.slice();
  const target = reverse(source);
  const originalTarget = target.slice();
  const optimizer = finish(new PixelOptimizer({ source, target, width: 8, height: 8 }));
  const first = optimizer.render();
  first.fill(0);
  assert.deepEqual(source, original);
  assert.deepEqual(target, originalTarget);
  assert.notDeepEqual(optimizer.render(), first);
});

test('maximum 512×512 input uses linear storage and produces a valid real trial', () => {
  const source = image(512 * 512, 9);
  const optimizer = new PixelOptimizer({ source, target: reverse(source), width: 512, height: 512, quality: 'fast' });
  const stats = optimizer.step(512);
  assert.equal(optimizer.permutation.length, 512 * 512);
  assert.equal(new Set(optimizer.permutation).size, 512 * 512);
  assert.equal(optimizer.render().byteLength, 512 * 512 * 4);
  assert.equal(stats.attempts, 512);
  assert.ok(stats.error <= stats.initialError);
  const retainedArrayBytes = Object.values(optimizer).filter(value => ArrayBuffer.isView(value)).reduce((sum, array) => sum + array.byteLength, 0);
  assert.ok(retainedArrayBytes < 32 * 1024 * 1024, `Unexpected retained memory ${retainedArrayBytes}`);
});

test('invalid dimensions, buffers, quality, seed, and step budgets fail clearly', () => {
  const valid = { source: image(4), target: image(4), width: 2, height: 2 };
  for (const dimensions of [{ width: 0 }, { width: 513 }, { height: 1.5 }, { height: -2 }]) {
    assert.throws(() => new PixelOptimizer({ ...valid, ...dimensions }), /dimensions/i);
  }
  assert.throws(() => new PixelOptimizer({ ...valid, source: new Uint8Array(16) }), /RGBA/);
  assert.throws(() => new PixelOptimizer({ ...valid, target: image(3) }), /RGBA/);
  assert.throws(() => new PixelOptimizer({ ...valid, quality: 'maximum' }), /quality/);
  assert.throws(() => new PixelOptimizer({ ...valid, seed: NaN }), /Seed/);
  const optimizer = new PixelOptimizer(valid);
  for (const budget of [0, -1, NaN, Infinity]) assert.throws(() => optimizer.step(budget), /budget/);
});
