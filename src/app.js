import { createDemo, decodeImage, sampleImage, workingSize } from './images.js';

const $ = id => document.getElementById(id);
const ui = Object.fromEntries(['resultCanvas', 'sourceCanvas', 'targetCanvas', 'sourceInput', 'targetInput', 'sourceName', 'targetName', 'swapImages', 'loadDemo', 'resolution', 'quality', 'fit', 'run', 'pause', 'step', 'reset', 'download', 'speed', 'showTrials', 'viewResult', 'viewTarget', 'viewSource', 'status', 'phase', 'trialInfo', 'progress', 'pixelCount', 'attempts', 'accepted', 'errorMetric', 'gain', 'elapsed', 'message'].map(id => [id, $(id)]));
const fmt = new Intl.NumberFormat();
let images = null;
let demoMode = false;
let sampled = null;
let result = null;
let worker = null;
let runId = 0;
let timer = null;
let running = false;
let pending = false;
let finished = false;
let view = 'result';
let stats = null;
const uploadTokens = { source: 0, target: 0 };

function message(text, isError = false) {
  ui.message.textContent = text;
  ui.message.dataset.error = String(isError);
  ui.message.classList.toggle('error', isError);
}

function drawPixels(canvas, pixels, width, height) {
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
  const context = canvas.getContext('2d');
  context.putImageData(new ImageData(pixels, width, height), 0, 0);
}

function render() {
  if (!sampled) return;
  const { width, height } = sampled;
  let pixels = view === 'target' ? sampled.target : view === 'source' ? sampled.source : result;
  if (!pixels) pixels = sampled.source;
  // The exported image always uses the accepted state. Trial overlays are display-only.
  drawPixels(ui.resultCanvas, pixels, width, height);
  ui.resultCanvas.setAttribute('aria-label', `${view} image, ${width} by ${height} pixels`);
  if (view === 'result' && ui.showTrials.checked && stats?.trial && !stats.done) {
    const trial = stats.trial;
    const context = ui.resultCanvas.getContext('2d');
    if (!trial.accepted && trial.preview) {
      for (const { position, rgba } of trial.preview) {
        context.fillStyle = `rgba(${rgba[0]},${rgba[1]},${rgba[2]},${rgba[3] / 255})`;
        context.fillRect(position % width, Math.floor(position / width), 1, 1);
      }
    }
    context.strokeStyle = trial.accepted ? '#a8f0ba' : '#ffaf75';
    context.lineWidth = Math.max(0.6, width / 650);
    const size = Math.max(2, Math.ceil(width / 100));
    for (const position of [trial.a, trial.b]) {
      if (!Number.isInteger(position) || position < 0 || position >= width * height) continue;
      context.strokeRect(position % width - size / 2, Math.floor(position / width) - size / 2, size + 1, size + 1);
    }
  }
}

function setView(next) {
  view = next;
  for (const name of ['result', 'target', 'source']) {
    const button = ui[`view${name[0].toUpperCase()}${name.slice(1)}`];
    button.setAttribute('aria-pressed', String(name === view));
    button.classList.toggle('selected', name === view);
  }
  render();
}

function controls() {
  const active = Boolean(worker);
  ui.run.disabled = running || pending || !sampled;
  ui.run.textContent = finished ? 'Run again' : active ? 'Resume machine' : 'Run machine';
  ui.pause.disabled = !running;
  ui.step.disabled = running || pending || finished || !sampled;
  ui.download.disabled = !result;
  ui.status.textContent = pending && !stats ? 'Preparing' : running ? 'Running' : finished ? 'Complete' : active ? 'Paused' : 'Ready';
  ui.status.dataset.state = running ? 'running' : finished ? 'done' : 'idle';
}

function showStats(next) {
  stats = next;
  const progress = Math.max(0, Math.min(1, Number(next.progress) || 0));
  ui.progress.value = progress;
  ui.phase.textContent = (next.phase || 'Ready').replaceAll('-', ' ');
  ui.attempts.textContent = fmt.format(next.attempts || 0);
  ui.accepted.textContent = fmt.format(next.accepted || 0);
  ui.errorMetric.textContent = Number.isFinite(next.error) ? next.error.toFixed(3) : '—';
  const gain = next.initialError > 0 ? 100 * (1 - next.error / next.initialError) : 0;
  ui.gain.textContent = `${Math.max(0, gain).toFixed(1)}%`;
  ui.elapsed.textContent = `${((next.elapsedMs || 0) / 1000).toFixed(1)}s`;
  const trial = next.trial;
  if (next.done) {
    ui.trialInfo.textContent = 'Complete. Every sampled source pixel accounted for.';
    delete ui.trialInfo.dataset.accepted;
  } else if (trial) {
    const delta = trial.after - trial.before;
    const coords = position => `(${position % sampled.width}, ${Math.floor(position / sampled.width)})`;
    const kind = trial.kind === 'swap' ? 'swap' : `${trial.count || 2}-pixel ${trial.kind || 'assignment'}`;
    const partial = !trial.accepted && trial.count > (trial.preview?.length || 0) ? ` · preview ${trial.preview?.length || 0}/${trial.count}` : '';
    ui.trialInfo.textContent = `${trial.accepted ? 'Accepted' : 'Rejected'} ${kind} · ${coords(trial.a)} / ${coords(trial.b)} · Δ ${Number.isFinite(delta) ? delta.toFixed(4) : '—'}${partial}`;
    ui.trialInfo.dataset.accepted = String(trial.accepted);
  } else {
    ui.trialInfo.textContent = next.done ? 'Optimization complete. Every sampled source pixel accounted for.' : 'Preparing the color transport search…';
    delete ui.trialInfo.dataset.accepted;
  }
}

function stop() {
  clearTimeout(timer);
  timer = null;
  worker?.terminate();
  worker = null;
  ++runId;
  running = false;
  pending = false;
}

function resetMetrics() {
  stats = null;
  finished = false;
  ui.progress.value = 0;
  ui.phase.textContent = 'Awaiting instruction';
  ui.attempts.textContent = '0';
  ui.accepted.textContent = '0';
  ui.errorMetric.textContent = '—';
  ui.gain.textContent = '0.0%';
  ui.elapsed.textContent = '0.0s';
  ui.trialInfo.textContent = 'Accepted pixels snap into place. Inspect mode exposes one trial at a time.';
  delete ui.trialInfo.dataset.accepted;
}

function prepare() {
  stop();
  resetMetrics();
  if (!images) return;
  const { width, height } = workingSize(images.target.width, images.target.height, Number(ui.resolution.value));
  try {
    if (demoMode && (images.target.width !== width || images.target.height !== height)) {
      images.source.close(); images.target.close();
      images = createDemo(width, height);
    }
    sampled = {
      width, height,
      source: sampleImage(images.source.image, width, height, ui.fit.value),
      target: sampleImage(images.target.image, width, height, 'cover'),
    };
    result = sampled.source.slice();
    drawPixels(ui.sourceCanvas, sampled.source, width, height);
    drawPixels(ui.targetCanvas, sampled.target, width, height);
    ui.sourceName.textContent = images.source.name;
    ui.targetName.textContent = images.target.name;
    ui.sourceName.title = `${images.source.width} × ${images.source.height} original`;
    ui.targetName.title = `${images.target.width} × ${images.target.height} original`;
    ui.pixelCount.textContent = `${fmt.format(width * height)} · ${width} × ${height}`;
    setView('result');
    message(`Ready. ${fmt.format(width * height)} source pixels, each used exactly once at the working resolution.`);
  } catch (error) { sampled = null; result = null; message(error.message, true); }
  controls();
}

function schedule() {
  clearTimeout(timer);
  if (!running || pending || !worker || finished || document.hidden) return;
  const speed = ui.speed.value;
  timer = setTimeout(() => requestStep(speed === 'inspect' ? 1 : speed === 'normal' ? 512 : 16384), speed === 'inspect' ? 180 : speed === 'normal' ? 40 : 0);
}

function requestStep(budget) {
  if (!worker || pending || finished) return;
  pending = true;
  worker.postMessage({ type: 'step', runId, budget });
  controls();
}

function start(auto = true) {
  if (!sampled) return;
  if (worker && !finished) {
    running = auto;
    if (auto) schedule(); else requestStep(1);
    controls(); return;
  }
  stop();
  resetMetrics();
  result = sampled.source.slice();
  setView('result');
  running = auto;
  pending = true;
  const id = runId;
  try { worker = new Worker(new URL('./optimizer.worker.js', import.meta.url), { type: 'module' }); }
  catch (error) { stop(); controls(); message(`Could not start the optimizer: ${error.message}`, true); return; }
  worker.onerror = event => {
    if (runId !== id) return;
    stop(); controls(); message(`The optimizer stopped: ${event.message || 'browser worker unavailable'}. Try a smaller resolution.`, true);
  };
  worker.onmessage = ({ data }) => {
    if (data.runId !== id || runId !== id) return;
    pending = false;
    if (data.type === 'error') { stop(); controls(); message(data.message, true); return; }
    if (data.pixels) result = data.pixels instanceof Uint8ClampedArray ? data.pixels : new Uint8ClampedArray(data.pixels);
    if (data.stats) showStats(data.stats);
    render();
    if (data.type === 'done' || data.stats?.done) {
      finished = true; running = false;
      worker?.terminate(); worker = null;
      message('Finished. Download the accepted result, compare it with the target, or run again to replay the same search.');
    } else if (data.type === 'ready' && !auto) {
      requestStep(1);
    } else schedule();
    controls();
  };
  const source = sampled.source.slice();
  const target = sampled.target.slice();
  worker.postMessage({ type: 'start', runId: id, source, target, width: sampled.width, height: sampled.height, quality: ui.quality.value, seed: 42 }, [source.buffer, target.buffer]);
  message('Optimizing locally. Change playback speed at any time; pause to inspect individual trials.');
  controls();
}

async function upload(kind, file) {
  if (!file) return;
  const token = ++uploadTokens[kind];
  stop(); controls();
  message(`Reading ${file.name}…`);
  try {
    const decoded = await decodeImage(file);
    if (token !== uploadTokens[kind]) { decoded.close(); return; }
    images[kind].close();
    images[kind] = decoded;
    demoMode = false;
    prepare();
  } catch (error) {
    if (token === uploadTokens[kind]) message(error.message, true);
  } finally { ui[`${kind}Input`].value = ''; controls(); }
}

function demo() {
  ++uploadTokens.source; ++uploadTokens.target;
  images?.source.close(); images?.target.close();
  demoMode = true;
  const width = Number(ui.resolution.value);
  images = createDemo(width, Math.round(width * 0.75));
  prepare();
  message('Shared-palette demo loaded. Upload your own two images, or run the machine to try it.');
}

ui.run.addEventListener('click', () => start(true));
ui.pause.addEventListener('click', () => {
  running = false; clearTimeout(timer); controls();
  message('Paused. The current batch finishes, then Step tests one proposal.');
});
ui.step.addEventListener('click', () => start(false));
ui.reset.addEventListener('click', prepare);
ui.speed.addEventListener('change', () => { schedule(); message(ui.speed.value === 'inspect' ? 'Inspect: each frame shows one real trial. Pause and use Step for manual control.' : 'Playback batches real trials. The inspector shows the most recent trial in each frame.'); });
for (const setting of ['resolution', 'quality', 'fit']) ui[setting].addEventListener('change', prepare);
for (const kind of ['source', 'target']) {
  ui[`${kind}Input`].addEventListener('change', event => upload(kind, event.target.files[0]));
  const zone = ui[`${kind}Input`].closest('label') || ui[`${kind}Input`].parentElement;
  zone.addEventListener('dragover', event => { event.preventDefault(); zone.classList.add('drag-over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
  zone.addEventListener('drop', event => { event.preventDefault(); zone.classList.remove('drag-over'); upload(kind, event.dataTransfer.files[0]); });
  ui[`view${kind[0].toUpperCase()}${kind.slice(1)}`].addEventListener('click', () => setView(kind));
}
ui.viewResult.addEventListener('click', () => setView('result'));
ui.showTrials.addEventListener('change', render);
ui.loadDemo.addEventListener('click', demo);
ui.swapImages.addEventListener('click', () => {
  ++uploadTokens.source; ++uploadTokens.target;
  demoMode = false;
  [images.source, images.target] = [images.target, images.source]; prepare();
});
ui.download.addEventListener('click', () => {
  if (!result || !sampled) return;
  const canvas = document.createElement('canvas');
  drawPixels(canvas, result, sampled.width, sampled.height);
  canvas.toBlob(blob => {
    if (!blob) { message('PNG export failed. Please try again.', true); return; }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = `pixel-machine-${canvas.width}x${canvas.height}.png`;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    message('PNG exported at the working resolution, using only accepted pixels.');
  }, 'image/png');
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(timer); else schedule();
});
window.addEventListener('beforeunload', () => { stop(); images?.source.close(); images?.target.close(); });
demo();
