/**
 * Pixel Machine: a bounded-memory, deterministic discrete transport optimizer.
 * Every state is a bijection from target positions to original source pixels.
 * The cost is squared Euclidean OKLab distance, plus (Δalpha / 2)^2. Colors
 * are compared composited on white; byte-exact RGBA tuples are never modified.
 * Large-image transport is approximate. Hungarian subproblems are exact.
 */
const CHANNELS = 4;
const SCALE = 10_000;
const LEAF_SIZE = 16;
const EPSILON = 1e-13;
const QUALITIES = { fast: 4, balanced: 16, deep: 64 };
const LINEAR = Float64Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});

/** Returns the exact feature representation used by the optimizer. */
export function rgbaToOklab(pixels) {
  const features = new Float64Array(pixels.length);
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3] / 255;
    const r = LINEAR[pixels[i]] * alpha + 1 - alpha;
    const g = LINEAR[pixels[i + 1]] * alpha + 1 - alpha;
    const b = LINEAR[pixels[i + 2]] * alpha + 1 - alpha;
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    features[i] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
    features[i + 1] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    features[i + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    features[i + 3] = alpha * 0.5;
  }
  return features;
}

function distance(sourceFeatures, sourceId, targetFeatures, targetId) {
  const s = sourceId * CHANNELS;
  const t = targetId * CHANNELS;
  const l = sourceFeatures[s] - targetFeatures[t];
  const a = sourceFeatures[s + 1] - targetFeatures[t + 1];
  const b = sourceFeatures[s + 2] - targetFeatures[t + 2];
  const alpha = sourceFeatures[s + 3] - targetFeatures[t + 3];
  return l * l + a * a + b * b + alpha * alpha;
}

function compare(ids, i, pivotId, features, axis) {
  const id = ids[i];
  return features[id * 4 + axis] - features[pivotId * 4 + axis] || id - pivotId;
}

// In-place median partition: O(n) expected work and no color-distance matrix.
function selectMedian(ids, start, end, median, features, axis) {
  let left = start;
  let right = end - 1;
  while (left < right) {
    const pivot = ids[(left + right) >>> 1];
    let i = left;
    let j = right;
    while (i <= j) {
      while (compare(ids, i, pivot, features, axis) < 0) i++;
      while (compare(ids, j, pivot, features, axis) > 0) j--;
      if (i <= j) {
        const tmp = ids[i]; ids[i] = ids[j]; ids[j] = tmp;
        i++; j--;
      }
    }
    if (median <= j) right = j;
    else if (median >= i) left = i;
    else return;
  }
}

// Rectangular Hungarian specialization for equal, small row/column sets.
// result[row] is a source column, minimizing the COMPLETE block cost.
function assignment(cost, count) {
  const u = new Float64Array(count + 1);
  const v = new Float64Array(count + 1);
  const p = new Int32Array(count + 1);
  const way = new Int32Array(count + 1);
  const minv = new Float64Array(count + 1);
  const used = new Uint8Array(count + 1);
  for (let row = 1; row <= count; row++) {
    p[0] = row;
    minv.fill(Infinity);
    used.fill(0);
    let j0 = 0;
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= count; j++) {
        if (used[j]) continue;
        const cur = cost[(i0 - 1) * count + j - 1] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= count; j++) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; }
        else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }
  const result = new Uint32Array(count);
  for (let j = 1; j <= count; j++) result[p[j] - 1] = j - 1;
  return result;
}

export class PixelOptimizer {
  constructor({ source, target, width, height, quality = 'balanced', seed = 42 } = {}) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 512 || height > 512) {
      throw new Error('Working dimensions must be whole numbers between 1 and 512.');
    }
    this.count = width * height;
    if (!(source instanceof Uint8ClampedArray) || !(target instanceof Uint8ClampedArray) || source.length !== this.count * 4 || target.length !== this.count * 4) {
      throw new Error('Source and target must be equal-size RGBA Uint8ClampedArray images.');
    }
    if (!Object.hasOwn(QUALITIES, quality)) throw new Error('Unknown quality setting.');
    if (!Number.isSafeInteger(seed)) throw new Error('Seed must be a safe integer.');
    this.width = width;
    this.height = height;
    this.quality = quality;
    this.source = source.slice();
    this.target = target.slice();
    this.sourceFeatures = rgbaToOklab(this.source);
    this.targetFeatures = rgbaToOklab(this.target);
    this.permutation = Uint32Array.from({ length: this.count }, (_, i) => i);
    this.inverse = this.permutation.slice();
    this.randomState = (seed >>> 0) || 0x9e3779b9;
    this.attempts = 0;
    this.accepted = 0;
    this.totalError = 0;
    for (let i = 0; i < this.count; i++) this.totalError += this.cost(i, i);
    this.initialError = this.totalError / this.count * SCALE;
    this.trial = null;
    this.phase = 'transport';
    this.transportIndex = 0;
    this.refinementIndex = 0;
    this.refinementLimit = this.count * QUALITIES[quality];
    this.stale = 0;
    this.cycles = null;
    this.cycleIndex = 0;
    this.done = this.totalError <= EPSILON || this.uniformSource();
    if (this.done) { this.phase = 'complete'; return; }

    // O(n) memory; only leaf-sized cost matrices are ever allocated.
    this.plan = new Uint32Array(this.count);
    this.targetOrder = this.permutation.slice();
    this.sourceOrder = this.permutation.slice();
    this.buildTransport(0, this.count);
    this.rank = new Uint32Array(this.count);
    this.plannedPosition = new Uint32Array(this.count);
    for (let i = 0; i < this.count; i++) {
      this.rank[this.targetOrder[i]] = i;
      this.plannedPosition[this.plan[i]] = i;
    }
    this.visitOrder = this.permutation.slice();
    for (let i = this.count - 1; i > 0; i--) {
      const j = this.randomInt(i + 1);
      const temp = this.visitOrder[i]; this.visitOrder[i] = this.visitOrder[j]; this.visitOrder[j] = temp;
    }
  }

  uniformSource() {
    for (let i = 4; i < this.sourceFeatures.length; i++) {
      if (Math.abs(this.sourceFeatures[i] - this.sourceFeatures[i % 4]) > EPSILON) return false;
    }
    return true;
  }

  random() {
    // Mulberry32: deterministic across supported JS engines, including seed=0.
    let t = this.randomState = (this.randomState + 0x6d2b79f5) >>> 0;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  randomInt(limit) { return Math.floor(this.random() * limit); }
  cost(sourceId, targetId) { return distance(this.sourceFeatures, sourceId, this.targetFeatures, targetId); }

  buildTransport(start, end) {
    const count = end - start;
    // Tiny images get a globally exact assignment; large images use exact leaves.
    if (count <= LEAF_SIZE || (start === 0 && count === this.count && count <= 64)) {
      const costs = new Float64Array(count * count);
      for (let i = 0; i < count; i++) {
        for (let j = 0; j < count; j++) costs[i * count + j] = this.cost(this.sourceOrder[start + j], this.targetOrder[start + i]);
      }
      const result = assignment(costs, count);
      for (let i = 0; i < count; i++) this.plan[this.targetOrder[start + i]] = this.sourceOrder[start + result[i]];
      return;
    }
    const sums = new Float64Array(4);
    const squares = new Float64Array(4);
    const samples = Math.min(32, count);
    for (let s = 0; s < samples; s++) {
      const pos = start + Math.floor(s * count / samples);
      for (let axis = 0; axis < 4; axis++) {
        const a = this.sourceFeatures[this.sourceOrder[pos] * 4 + axis];
        const b = this.targetFeatures[this.targetOrder[pos] * 4 + axis];
        sums[axis] += a + b;
        squares[axis] += a * a + b * b;
      }
    }
    let axis = 0;
    let bestVariance = -1;
    for (let d = 0; d < 4; d++) {
      const variance = squares[d] - sums[d] * sums[d] / (samples * 2);
      if (variance > bestVariance) { bestVariance = variance; axis = d; }
    }
    const mid = (start + end) >>> 1;
    selectMedian(this.sourceOrder, start, end, mid, this.sourceFeatures, axis);
    selectMedian(this.targetOrder, start, end, mid, this.targetFeatures, axis);
    this.buildTransport(start, mid);
    this.buildTransport(mid, end);
  }

  preview(positions, sourceIds) {
    const result = [];
    for (let i = 0; i < Math.min(8, positions.length); i++) {
      const offset = sourceIds[i] * 4;
      result.push({ position: positions[i], rgba: Array.from(this.source.subarray(offset, offset + 4)) });
    }
    return result;
  }

  record(kind, positions, sourceIds, before, after) {
    const accepted = after < before - EPSILON;
    this.attempts++;
    if (accepted) {
      for (let i = 0; i < positions.length; i++) {
        const position = positions[i];
        const sourceId = sourceIds[i];
        this.permutation[position] = sourceId;
        this.inverse[sourceId] = position;
      }
      this.totalError = Math.max(0, this.totalError + after - before);
      this.accepted++;
      this.stale = 0;
    } else this.stale++;
    const count = positions.length;
    this.trial = {
      kind, count, a: positions[0], b: positions[count - 1], accepted,
      before: before * SCALE / count, after: after * SCALE / count,
      delta: (after - before) * SCALE / count,
    };
    // Materialize the displayed candidate only once per emitted frame, not
    // millions of times inside a timewarp batch. These arrays are immutable.
    this.trialPositions = positions;
    this.trialSources = sourceIds;
    return accepted;
  }

  trySwap(a, b) {
    const sa = this.permutation[a];
    const sb = this.permutation[b];
    const before = this.cost(sa, a) + this.cost(sb, b);
    const after = this.cost(sb, a) + this.cost(sa, b);
    this.record('swap', [a, b], [sb, sa], before, after);
  }

  prepareCycles() {
    // Relative permutation cycles can be committed atomically. Accepting only
    // improving cycles yields a state at least as good as the full proposal.
    const visited = new Uint8Array(this.count);
    this.cycles = [];
    for (let start = 0; start < this.count; start++) {
      if (visited[start]) continue;
      const cycle = [];
      let position = start;
      do {
        visited[position] = 1;
        cycle.push(position);
        position = this.inverse[this.plan[position]];
      } while (!visited[position]);
      if (cycle.length > 1) this.cycles.push(Uint32Array.from(cycle));
    }
  }

  tryCycle(positions) {
    const sources = new Uint32Array(positions.length);
    let before = 0;
    let after = 0;
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i];
      sources[i] = this.plan[p];
      before += this.cost(this.permutation[p], p);
      after += this.cost(sources[i], p);
    }
    this.record('cycle', positions, sources, before, after);
  }

  tryAssignment() {
    const count = Math.min(LEAF_SIZE, this.count);
    const first = this.randomInt(this.count - count + 1);
    const positions = this.targetOrder.subarray(first, first + count);
    const sources = Uint32Array.from(positions, p => this.permutation[p]);
    const costs = new Float64Array(count * count);
    let before = 0;
    for (let i = 0; i < count; i++) {
      for (let j = 0; j < count; j++) costs[i * count + j] = this.cost(sources[j], positions[i]);
      before += costs[i * count + i];
    }
    const result = assignment(costs, count);
    const candidate = new Uint32Array(count);
    let after = 0;
    for (let i = 0; i < count; i++) { candidate[i] = sources[result[i]]; after += costs[i * count + result[i]]; }
    this.record('assignment', positions, candidate, before, after);
  }

  refine() {
    if (this.refinementIndex % 32 === 0) { this.tryAssignment(); return; }
    const a = this.randomInt(this.count);
    const mode = this.randomInt(10);
    let b;
    if (mode < 4) {
      // Find a target-color neighborhood appropriate for this source color.
      const desiredRank = this.rank[this.plannedPosition[this.permutation[a]]];
      const radius = [16, 64, 256, 1024][this.randomInt(4)];
      const rank = Math.max(0, Math.min(this.count - 1, desiredRank + this.randomInt(radius * 2 + 1) - radius));
      b = this.targetOrder[rank];
    } else if (mode < 8) {
      // Look up a source color appropriate for target a, wherever it now lives.
      const radius = [4, 16, 64, 256][this.randomInt(4)];
      const rank = Math.max(0, Math.min(this.count - 1, this.rank[a] + this.randomInt(radius * 2 + 1) - radius));
      b = this.inverse[this.plan[this.targetOrder[rank]]];
    } else if (mode === 8) {
      const x = a % this.width;
      const y = Math.floor(a / this.width);
      const nx = Math.max(0, Math.min(this.width - 1, x + this.randomInt(17) - 8));
      const ny = Math.max(0, Math.min(this.height - 1, y + this.randomInt(17) - 8));
      b = ny * this.width + nx;
    } else b = this.randomInt(this.count);
    this.trySwap(a, b);
  }

  step(budget = 1) {
    if (!Number.isFinite(budget) || budget < 1) throw new Error('Step budget must be a positive finite number.');
    const limit = Math.min(32_768, Math.floor(budget));
    for (let i = 0; i < limit && !this.done; i++) {
      if (this.phase === 'transport') {
        const a = this.visitOrder[this.transportIndex++];
        this.trySwap(a, this.inverse[this.plan[a]]);
        if (this.transportIndex === this.count) {
          this.phase = 'cycle repair';
          this.prepareCycles();
        }
      } else if (this.phase === 'cycle repair') {
        if (this.cycleIndex < this.cycles.length) this.tryCycle(this.cycles[this.cycleIndex++]);
        else {
          this.phase = 'refinement';
          this.stale = 0;
          // No candidate was evaluated by this phase transition.
          i--;
        }
      } else {
        this.refine();
        this.refinementIndex++;
        if (this.refinementIndex >= this.refinementLimit || this.stale >= this.count * 4) this.done = true;
      }
      if (this.totalError <= EPSILON) this.done = true;
      if (this.done) this.phase = 'complete';
    }
    return this.stats();
  }

  stats() {
    const cycleProgress = this.cycles?.length ? this.cycleIndex / this.cycles.length : 0;
    const progress = this.done ? 1 : this.phase === 'transport' ? 0.3 * this.transportIndex / this.count : this.phase === 'cycle repair' ? 0.3 + 0.1 * cycleProgress : 0.4 + 0.6 * this.refinementIndex / this.refinementLimit;
    return {
      done: this.done, phase: this.phase, progress,
      attempts: this.attempts, accepted: this.accepted,
      error: this.totalError / this.count * SCALE,
      initialError: this.initialError,
      trial: this.trial ? { ...this.trial, preview: this.preview(this.trialPositions, this.trialSources) } : null,
    };
  }

  render() {
    const pixels = new Uint8ClampedArray(this.source.length);
    for (let p = 0; p < this.count; p++) {
      const s = this.permutation[p] * 4;
      const out = p * 4;
      pixels[out] = this.source[s]; pixels[out + 1] = this.source[s + 1];
      pixels[out + 2] = this.source[s + 2]; pixels[out + 3] = this.source[s + 3];
    }
    return pixels;
  }
}
