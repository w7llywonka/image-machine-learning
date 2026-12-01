# Pixel / Machine

A browser-local machine that rearranges the pixels of one image to resemble another. Upload a source and a target, choose how hard it should search, and watch real placement tests snap into place. There are no particle paths or interpolated movement animations.

The site is static, dependency-free HTML, CSS, and JavaScript ES modules. Computation runs in a Web Worker on the visitor’s device. It needs no API key, model download, backend, database, or image upload service. This is mathematical assignment optimization, not a trained machine-learning model.

## Run locally

Use Node.js 20 or newer; CI uses Node.js 22.

```sh
npm run dev
```

Open `http://localhost:3000`. Set `PORT` to use another port. Serve the site over HTTP or HTTPS: opening `index.html` as a `file://` URL will not reliably support module workers.

```sh
npm test
npm run build
```

No dependency installation is required. The build copies the application into `dist/`, ready for static hosting.

## Use the machine

1. Choose or drop a **source image** and a **target image**. A shared-palette demo is loaded initially.
2. Choose the working resolution, search depth, and source image fit.
3. Select **Run machine**. Switch between Result, Target, and Source to compare.
4. Pause and use **Step** to inspect one proposal, or change playback speed while the machine runs.
5. **Export PNG** saves the latest accepted arrangement at the native working dimensions. Trial highlights and rejected trial previews are never included in the exported image.

**Pause** lets an already running worker batch finish, then stops requesting more work. **Reset** returns to the sampled source. Changing resolution, search depth, or fit starts a fresh arrangement. **Run again** repeats the same deterministic search with seed `42`.

| Setting | Behavior |
| --- | --- |
| Working resolution | 64, 128, 256, or 512 pixels on the longest edge. The target’s aspect ratio determines the working dimensions. |
| Fast / Balanced / Deep | Up to 4 / 16 / 64 refinement proposals per pixel, in addition to transport and cycle repair. Search can finish early when exact or stalled. |
| Fill / crop | Scales the source to fill the target’s working dimensions and crops excess edges. |
| Fit / letterbox | Fits the whole source and fills the remaining area with `#111111`. |
| Inspect | One real proposal per frame, with a short viewing delay. Pause and Step provide manual control. |
| Normal | Up to 512 proposals per frame. |
| Timewarp | Up to 16,384 proposals per frame, with no deliberate viewing delay. |

Normal and Timewarp show the most recent trial in each batch, not every intermediate proposal. Playback changes batching and viewing delays, not the search order or final result for the same inputs and settings. A proposal may be a two-pixel swap, a larger permutation cycle, or a small exact assignment. Rejected proposals preview up to eight affected pixels; larger previews are labeled partial. Completed images show only the accepted arrangement. The tested and accepted counters count proposals, not individual pixels.

The compute-time metric includes optimizer preparation and worker search time. It excludes playback delays, drawing, and time spent paused. Actual wall-clock duration depends on device performance, image dimensions, and playback speed.

## What is preserved

Both images are first sampled to equal working dimensions using nearest-neighbor scaling. Transparency is composited onto `#111111`; letterboxing also adds this matte. The conservation guarantee begins **after this preprocessing**.

Every accepted state is a bijection: each sampled source pixel is used exactly once, with its byte values unchanged. The optimizer never borrows target colors, repaints source pixels, or duplicates a source pixel to fill a second destination. Its output is a permutation of the sampled source inventory, not of every pixel in the original full-resolution file.

If the source has no bright pixels, rearrangement cannot produce a bright target. More generally, different color distributions impose an unavoidable error. A deeper search can improve placement but cannot remove a palette mismatch.

The procedural demo is deliberately generated at the chosen working dimensions with an identical pixel inventory in source and target. It demonstrates reconstruction when an exact match is possible. Arbitrary uploads usually do not share a palette.

## How the optimizer works

The engine minimizes perceptual color mismatch over a one-to-one assignment. For the opaque pixels supplied by the site, the displayed error is:

```text
error = (10,000 / pixel_count) × Σ || OKLab(source[assignment[p]]) − OKLab(target[p]) ||²
```

This is a scaled mean squared OKLab distance, not a percentage, a similarity score, or a standardized Delta E measurement. Lower is better. Improvement is the relative reduction from the source’s initial arrangement.

The search has several parts:

1. **Hierarchical color transport.** Source and target pixels are recursively divided into balanced groups along a high-variance perceptual color axis. Exact Hungarian assignments solve leaf groups of at most 16 pixels, producing a strong approximate global plan without allocating a full image-sized cost matrix.
2. **Transport-guided swaps.** The machine tests moving source pixels toward the plan’s assigned positions. It accepts a swap only when its total objective decreases.
3. **Cycle repair.** A relative permutation cycle can move many pixels together. The engine evaluates and, when beneficial, commits a whole cycle atomically. This allows improvements that a sequence of individually greedy swaps could miss.
4. **Refinement.** Seeded proposals combine color-neighborhood searches, spatial neighbors, global random swaps, and additional exact 16-pixel assignments. Only improvements are retained.

Every accepted proposal preserves the permutation and decreases the objective, within floating-point tolerance. Rejected proposals are real measured candidates. Turning on trial display lets you see the latest candidate’s locations and change in error; the accepted result remains separate from that overlay.

The engine uses linear retained storage in the pixel count and small local cost matrices. Its preparation still takes computation, especially at 512 pixels with a large target. It is designed to avoid the quadratic memory cost of solving a full photographic assignment matrix.

**Optimality:** inputs of at most 64 total pixels use a globally exact Hungarian plan. Larger images use an approximation and refinement; a global optimum is not guaranteed. The 64-pixel working-resolution option means a longest edge of 64, usually thousands of total pixels, so it does not imply a globally exact solve.

The standalone engine also accepts RGBA tuples, compares color composited on white, and adds `(Δalpha / 2)²` to its distance. The website’s preprocessing makes its pixels opaque, so that alpha term is zero in normal site runs.

One measured Node.js run in the development Cloud environment, using two deterministic random RGB images at 512 × 512, completed Fast in 2.1 seconds, Balanced in 5.7 seconds, and Deep in 22.8 seconds. Those searches evaluated about 1.31 million, 4.46 million, and 17.04 million proposals respectively; preparation took about 0.6 seconds and retained engine typed arrays were under 32 MiB. These are engine measurements on that machine, not browser latency or total browser memory promises. Device speed, decoding, frame transfers, rendering, and playback delays change the experience.

## Image support and limits

- PNG, JPEG, WebP, AVIF, GIF, and SVG are accepted when the current browser can decode them. HEIC/HEIF and other formats are browser-dependent; convert to PNG, JPEG, or WebP if decoding fails.
- Animated images are treated as a single still image, not as a frame sequence. The bitmap decoder uses its still frame; the fallback freezes the first loaded frame available to the browser.
- Files are limited to **40 MiB** and decoded images to **80 megapixels**. Dimension checks happen after decoding, so very large or complex files can still be demanding for the browser.
- Working images have a maximum longest edge of 512 pixels, or at most 262,144 pixels for a square image. PNG exports use these working dimensions.
- Input images remain on the device. The application has no upload endpoint, third-party analytics, remote fonts, or remote image dependencies.

## Deploy without a server

Run `npm run build` and publish the contents of `dist/` using any static host that serves JavaScript modules with the correct MIME type. Relative asset and worker paths support deployment under a project subdirectory.

| Host | Configuration |
| --- | --- |
| GitHub Pages | Use a Pages deployment workflow that uploads `dist/` as the Pages artifact. Enable Pages with GitHub Actions in repository settings. |
| Cloudflare Pages | Build command: `npm run build`. Output directory: `dist`. |
| Netlify | Build command: `npm run build`. Publish directory: `dist`. |
| Vercel | Framework preset: Other. Build command: `npm run build`. Output directory: `dist`. |

These deployments require no function runtime or service credentials. `_headers` contains static security headers for hosts that support that file. The included CI workflow tests and builds; it does not enable hosting or publish deployments.

## Code and verification

| File | Responsibility |
| --- | --- |
| `src/engine.js` | Deterministic assignment optimizer and color conversion, usable independently of the browser. |
| `src/optimizer.worker.js` | Worker protocol, bounded batches, transferred render buffers, and compute timing. |
| `src/images.js` | Local decoding, sampling, input limits, and procedural demo. |
| `src/app.js` | Uploads, playback, trial display, comparison, and PNG export. |
| `index.html`, `src/style.css` | Minimal responsive interface. |
| `scripts/serve.mjs`, `scripts/build.mjs` | Dependency-free development server and static build. |

`npm test` checks pixel-inventory preservation, independently recalculated monotone error, tiny assignments against brute-force optima, exact shared-palette reconstruction, deterministic batching, quality improvements, degenerate inputs, maximum working dimensions, and invalid-input handling. GitHub Actions runs the tests and static build on Node.js 22 for pushes and pull requests.
