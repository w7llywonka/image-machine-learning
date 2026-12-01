import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';

// Run the actual browser worker module in a separate JS thread. The adapter
// supplies only the browser message API; both directions use real transfers.
async function workerHarness(t) {
  const moduleUrl = new URL('../src/optimizer.worker.js', import.meta.url).href;
  const worker = new Worker(`
    const { parentPort } = require('node:worker_threads');
    let requestId, transfers;
    globalThis.self = { postMessage(message, transfer = []) {
      const before = transfer.map(buffer => buffer.byteLength);
      parentPort.postMessage({ kind: 'event', requestId, message }, transfer);
      transfers.push({ before, after: transfer.map(buffer => buffer.byteLength) });
    }};
    import(${JSON.stringify(moduleUrl)}).then(() => {
      parentPort.on('message', request => {
        requestId = request.id;
        transfers = [];
        self.onmessage({ data: request.message });
        parentPort.postMessage({ kind: 'handled', requestId, transfers });
      });
      parentPort.postMessage({ kind: 'loaded' });
    });
  `, { eval: true });
  t.after(() => worker.terminate());
  const pending = new Map();
  let nextId = 0;
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  worker.on('error', error => {
    readyReject(error);
    for (const request of pending.values()) request.reject(error);
  });
  worker.on('message', event => {
    if (event.kind === 'loaded') { readyResolve(); return; }
    const request = pending.get(event.requestId);
    if (!request) return;
    if (event.kind === 'event') request.messages.push(event.message);
    else {
      pending.delete(event.requestId);
      request.resolve({ messages: request.messages, transfers: event.transfers });
    }
  });
  await ready;
  return (message, transfer = []) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject, messages: [] });
    worker.postMessage({ id, message }, transfer);
  });
}

function fixture(runId = 'run-1') {
  return {
    type: 'start', runId, width: 2, height: 2, quality: 'fast', seed: 42,
    source: new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 0, 0, 0, 255]),
    target: new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255]),
  };
}

function onlyMessage(result) {
  assert.equal(result.messages.length, 1, 'one response per start/step request');
  return result.messages[0];
}

test('worker transfers the source frame and completes real optimization with coherent stats', { timeout: 5000 }, async t => {
  const send = await workerHarness(t);
  const input = fixture();
  const original = input.source.slice();
  const target = input.target.slice();
  const started = await send(input, [input.source.buffer, input.target.buffer]);
  assert.equal(input.source.byteLength, 0, 'input buffer ownership moved into worker');
  assert.equal(input.target.byteLength, 0);
  const ready = onlyMessage(started);
  assert.equal(ready.type, 'ready');
  assert.equal(ready.runId, 'run-1');
  assert.equal(ready.width, 2);
  assert.equal(ready.height, 2);
  assert.ok(ready.pixels instanceof Uint8ClampedArray);
  assert.deepEqual(ready.pixels, original);
  assert.equal(ready.stats.attempts, 0);
  assert.equal(ready.stats.trial, null);
  assert.ok(ready.stats.elapsedMs >= 0);
  assert.deepEqual(started.transfers, [{ before: [16], after: [0] }]);

  const frame = onlyMessage(await send({ type: 'step', runId: 'run-1', budget: 1 }));
  assert.equal(frame.type, 'frame');
  assert.equal(frame.stats.attempts, 1);
  assert.ok(frame.stats.trial);
  assert.ok(frame.stats.error <= ready.stats.error);
  assert.ok(frame.stats.elapsedMs >= ready.stats.elapsedMs);

  const result = await send({ type: 'step', runId: 'run-1', budget: 1000 });
  const done = onlyMessage(result);
  assert.equal(done.type, 'done');
  assert.equal(done.stats.done, true);
  assert.equal(done.stats.progress, 1);
  assert.ok(done.stats.attempts > frame.stats.attempts);
  assert.ok(done.stats.accepted > 0);
  assert.ok(done.stats.error < 1e-8);
  assert.ok(done.stats.elapsedMs >= frame.stats.elapsedMs);
  assert.deepEqual(done.pixels, target);
  assert.deepEqual(result.transfers, [{ before: [16], after: [0] }]);
  assert.deepEqual(ready.pixels, original, 'later frames do not mutate the first frame');
});

test('worker ignores stale steps and stops, and stays reusable after stopping the current run', { timeout: 5000 }, async t => {
  const send = await workerHarness(t);
  onlyMessage(await send(fixture('current')));
  assert.deepEqual((await send({ type: 'step', runId: 'stale', budget: 1 })).messages, []);
  assert.deepEqual((await send({ type: 'stop', runId: 'stale' })).messages, []);
  const frame = onlyMessage(await send({ type: 'step', runId: 'current', budget: 1 }));
  assert.equal(frame.stats.attempts, 1, 'stale step never advanced the optimizer');
  assert.deepEqual((await send({ type: 'stop', runId: 'current' })).messages, []);
  assert.deepEqual((await send({ type: 'step', runId: 'current', budget: 1 })).messages, []);
  assert.equal(onlyMessage(await send(fixture('next'))).type, 'ready');
  assert.equal(onlyMessage(await send({ type: 'step', runId: 'next', budget: 1000 })).type, 'done');
});

test('worker reports malformed inputs and invalid budgets, then accepts a fresh run', { timeout: 5000 }, async t => {
  const send = await workerHarness(t);
  const invalid = fixture('invalid');
  invalid.source = new Uint8ClampedArray(3);
  const failure = onlyMessage(await send(invalid));
  assert.equal(failure.type, 'error');
  assert.equal(failure.runId, 'invalid');
  assert.match(failure.message, /RGBA/);
  assert.deepEqual((await send({ type: 'step', runId: 'invalid', budget: 1 })).messages, []);
  onlyMessage(await send(fixture('valid')));
  const budgetFailure = onlyMessage(await send({ type: 'step', runId: 'valid', budget: 0 }));
  assert.equal(budgetFailure.type, 'error');
  assert.match(budgetFailure.message, /budget/);
  assert.deepEqual((await send({ type: 'stop', runId: 'old' })).messages, []);
  assert.equal(onlyMessage(await send(fixture('recovered'))).type, 'ready');
  assert.equal(onlyMessage(await send({ type: 'step', runId: 'recovered', budget: 1000 })).type, 'done');
});
