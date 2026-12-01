import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

async function availablePort() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

test('dev server serves the page and worker while protecting hidden files', { timeout: 8000 }, async t => {
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../scripts/serve.mjs', import.meta.url)), '--host', '127.0.0.1'], {
    env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  await new Promise((resolve, reject) => {
    let output = '';
    const cleanup = () => {
      child.stdout.off('data', onData);
      child.off('error', onError);
      child.off('exit', onExit);
    };
    const onData = chunk => {
      output += chunk;
      if (output.includes(origin)) { cleanup(); resolve(); }
    };
    const onError = error => { cleanup(); reject(error); };
    const onExit = code => { cleanup(); reject(new Error(`Server exited with ${code}: ${stderr}`)); };
    child.stdout.on('data', onData);
    child.once('error', onError);
    child.once('exit', onExit);
  });

  const get = pathname => fetch(origin + pathname, { signal: AbortSignal.timeout(2000) });
  const page = await get('/');
  assert.equal(page.status, 200, 'the repository root must resolve to index.html');
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.match(await page.text(), /<script[^>]+src="\.\/src\/app\.js"/);

  const worker = await get('/src/optimizer.worker.js');
  assert.equal(worker.status, 200);
  assert.match(worker.headers.get('content-type'), /^text\/javascript/);
  assert.match(await worker.text(), /import \{ PixelOptimizer \} from '\.\/engine\.js'/);

  const hidden = await get('/.git/config');
  assert.equal(hidden.status, 403);
  assert.equal(await hidden.text(), 'Forbidden');
  const missing = await get('/__missing_server_regression_asset__.js');
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), 'Not found');
});
