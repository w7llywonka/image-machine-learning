import { PixelOptimizer } from './engine.js';

let optimizer = null;
let activeRun = null;
let elapsedMs = 0;

function send(type) {
  const pixels = optimizer.render();
  self.postMessage({
    type, runId: activeRun, pixels,
    width: optimizer.width, height: optimizer.height,
    stats: { ...optimizer.stats(), elapsedMs },
  }, [pixels.buffer]);
}

self.onmessage = ({ data }) => {
  try {
    if (data.type === 'start') {
      optimizer = null;
      activeRun = data.runId;
      const started = performance.now();
      optimizer = new PixelOptimizer(data);
      elapsedMs = performance.now() - started;
      send(optimizer.done ? 'done' : 'ready');
    } else if (data.type === 'step' && data.runId === activeRun && optimizer) {
      const started = performance.now();
      optimizer.step(data.budget);
      elapsedMs += performance.now() - started;
      send(optimizer.done ? 'done' : 'frame');
    } else if (data.type === 'stop' && data.runId === activeRun) {
      optimizer = null;
      activeRun = null;
    }
  } catch (error) {
    optimizer = null;
    self.postMessage({ type: 'error', runId: data.runId, message: error instanceof Error ? error.message : 'Optimization failed.' });
  }
};
