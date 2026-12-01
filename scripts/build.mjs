import { mkdir, rm, cp, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = path.join(root, 'dist');
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
for (const file of ['index.html', 'src', '_headers']) {
  await cp(path.join(root, file), path.join(out, file), { recursive: true });
}
const html = await readFile(path.join(out, 'index.html'), 'utf8');
if (!html.includes('src/app.js')) throw new Error('Missing application entry point');
console.log('Built static site in dist/ (no runtime dependencies).');
