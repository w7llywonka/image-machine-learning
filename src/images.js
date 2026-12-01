// Image decoding and sampling stay on the device. The optimizer preserves the
// sampled, opaque pixel inventory; decoding, resizing and matte compositing are
// preprocessing steps rather than part of that conservation guarantee.
const MAX_FILE_BYTES = 40 * 1024 * 1024;
const MAX_DECODED_PIXELS = 80_000_000;
export const MATTE_COLOR = '#111111';

function checkDimensions(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new Error('This file does not contain a usable image.');
  }
  if (width * height > MAX_DECODED_PIXELS) {
    throw new Error('This image exceeds 80 megapixels. Resize it before loading.');
  }
}

/** Decode one still image without uploading it or making a network request. */
export async function decodeImage(file) {
  if (!(file instanceof Blob)) throw new Error('Choose an image file to continue.');
  if (file.size === 0) throw new Error('This file is empty. Choose another image.');
  if (file.size > MAX_FILE_BYTES) throw new Error('This image is larger than 40 MB. Choose a smaller file.');
  if (file.type && !file.type.startsWith('image/')) {
    throw new Error('Choose an image, such as PNG, JPEG, WebP, AVIF, GIF, or SVG.');
  }
  const name = typeof file.name === 'string' ? file.name : 'Uploaded image';

  if (typeof createImageBitmap === 'function') {
    let bitmap;
    try {
      // Browser decoders apply orientation metadata. Animated formats are read
      // as a still frame, not played or optimized as a sequence.
      bitmap = await createImageBitmap(file);
    } catch {
      // Some browsers support an image in <img> but not createImageBitmap (SVG,
      // for example). The object-URL fallback below uses the same local file.
    }
    if (bitmap) {
      try { checkDimensions(bitmap.width, bitmap.height); }
      catch (error) { bitmap.close(); throw error; }
      return { image: bitmap, width: bitmap.width, height: bitmap.height, name, close: () => bitmap.close() };
    }
  }

  const url = URL.createObjectURL(file);
  const image = new Image();
  image.decoding = 'async';
  try {
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('Your browser could not decode this image. Try exporting it as PNG, JPEG, or WebP.'));
      image.src = url;
    });
    checkDimensions(image.naturalWidth, image.naturalHeight);
    // Freeze animated images on their first loaded frame as well as we can in
    // browsers without createImageBitmap support. The canvas is the retained
    // still image, so future resampling cannot advance the animation.
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Your browser could not create an image canvas.');
    context.drawImage(image, 0, 0);
    // Check that the decoded file can be sampled now, before replacing an input.
    context.getImageData(0, 0, 1, 1);
    return {
      image: canvas, width: canvas.width, height: canvas.height, name,
      close: () => { canvas.width = 0; canvas.height = 0; },
    };
  } catch (error) {
    if (error?.name === 'SecurityError') {
      throw new Error('This image cannot be read safely by the browser. Export it as PNG and try again.');
    }
    throw error;
  } finally {
    image.onload = null;
    image.onerror = null;
    image.src = '';
    URL.revokeObjectURL(url);
  }
}

/** Set the target's working dimensions while preserving its aspect ratio. */
export function workingSize(imageWidth, imageHeight, longEdge) {
  checkDimensions(imageWidth, imageHeight);
  if (!Number.isInteger(longEdge) || longEdge < 1 || longEdge > 8192) {
    throw new Error('Choose a working resolution between 1 and 8192 pixels.');
  }
  const scale = longEdge / Math.max(imageWidth, imageHeight);
  return {
    width: Math.max(1, Math.round(imageWidth * scale)),
    height: Math.max(1, Math.round(imageHeight * scale)),
  };
}

/** Nearest-neighbor sampling, with transparent pixels composited on #111111. */
export function sampleImage(image, width, height, fit = 'cover') {
  if (!Number.isInteger(width) || !Number.isInteger(height)) throw new Error('Working dimensions must be whole pixels.');
  checkDimensions(width, height);
  if (fit !== 'cover' && fit !== 'contain') throw new Error('Choose crop or contain for image fitting.');
  const inputWidth = image.naturalWidth || image.videoWidth || image.width;
  const inputHeight = image.naturalHeight || image.videoHeight || image.height;
  checkDimensions(inputWidth, inputHeight);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Your browser could not create an image canvas.');
  context.fillStyle = MATTE_COLOR;
  context.fillRect(0, 0, width, height);
  context.imageSmoothingEnabled = false;
  const scale = (fit === 'cover' ? Math.max : Math.min)(width / inputWidth, height / inputHeight);
  const drawnWidth = inputWidth * scale;
  const drawnHeight = inputHeight * scale;
  try {
    context.drawImage(image, (width - drawnWidth) / 2, (height - drawnHeight) / 2, drawnWidth, drawnHeight);
    return context.getImageData(0, 0, width, height).data;
  } catch (error) {
    if (error?.name === 'SecurityError') throw new Error('This image cannot be sampled. Export it as PNG and try again.');
    throw error;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function canvasImage(pixels, width, height, name) {
  const image = document.createElement('canvas');
  image.width = width;
  image.height = height;
  image.getContext('2d').putImageData(new ImageData(pixels, width, height), 0, 0);
  return { image, width, height, name, close: () => { image.width = 0; image.height = 0; } };
}

const clamp = value => Math.max(0, Math.min(255, Math.round(value)));
const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const mix = (a, b, t) => a + (b - a) * t;

/** Original procedural artwork and a permutation of its exact RGBA inventory. */
export function createDemo(width = 512, height = 384) {
  if (!Number.isInteger(width) || !Number.isInteger(height)) throw new Error('Demo dimensions must be whole pixels.');
  checkDimensions(width, height);
  const pixels = new Uint8ClampedArray(width * height * 4);
  const size = Math.min(width, height);
  const radius = 0.305 * size;
  const centerX = width * 0.53;
  const centerY = height * 0.49;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const u = (x - centerX) / radius;
      const v = (y - centerY) / radius;
      const d = Math.hypot(u, v);
      const glow = Math.exp(-d * d * 0.9);
      let r = 12 + glow * 12 + y / height * 4;
      let g = 24 + glow * 16 + x / width * 6;
      let b = 37 + glow * 20 + (1 - y / height) * 9;

      // A tilted ring passes behind the upper hemisphere and in front below.
      const rx = u * 0.928 + v * 0.373;
      const ry = -u * 0.373 + v * 0.928;
      const ringRadius = Math.hypot(rx / 1.71, ry / 0.38);
      const ring = smooth(0.85, 0.87, ringRadius) * (1 - smooth(0.99, 1.015, ringRadius));
      const ringNoise = 0.85 + 0.15 * Math.sin(ringRadius * 280);
      const paintRing = () => {
        const t = ring * ringNoise;
        r = mix(r, 134 + 56 * (rx + 1.7) / 3.4, t);
        g = mix(g, 183 + 20 * (rx + 1.7) / 3.4, t);
        b = mix(b, 178, t);
      };
      if (ry < 0) paintRing();

      if (d <= 1) {
        const z = Math.sqrt(1 - Math.min(1, d * d));
        const light = Math.max(0, (-u * 0.64 - v * 0.42 + z * 0.66));
        const warmth = smooth(-0.45, 0.9, -u + v * 0.12);
        const bands = Math.sin(v * 18 + Math.sin(u * 3 + v * 2) * 2) * 0.5 + 0.5;
        const shading = 0.20 + 0.8 * light;
        r = mix(65, 254, warmth) * shading + bands * 13;
        g = mix(189, 119, warmth) * shading + bands * 7;
        b = mix(195, 66, warmth) * shading + bands * 4;
        const rim = (1 - smooth(0.0, 0.18, z)) * 0.3;
        r = mix(r, 161, rim); g = mix(g, 216, rim); b = mix(b, 203, rim);
      }
      if (ry >= 0) paintRing();

      // Small moon, placed separately to give the optimizer another crisp edge.
      const mx = (x - width * 0.18) / (size * 0.035);
      const my = (y - height * 0.24) / (size * 0.035);
      const moon = mx * mx + my * my;
      if (moon <= 1) {
        const moonLight = 0.38 + 0.62 * Math.max(0, -mx * 0.6 - my * 0.3 + Math.sqrt(1 - moon) * 0.75);
        r = 231 * moonLight; g = 219 * moonLight; b = 186 * moonLight;
      }
      const starHash = ((x * 73856093) ^ (y * 19349663)) >>> 0;
      if (d > 1.9 && starHash % 4801 === 0) { r = 130; g = 164; b = 167; }
      pixels[i] = clamp(r); pixels[i + 1] = clamp(g); pixels[i + 2] = clamp(b); pixels[i + 3] = 255;
    }
  }

  // Sort the exact target pixel inventory into a flowing spectral field. This
  // is a deliberately shared-palette demo; arbitrary uploads need not have the
  // same palette and may never achieve a zero-error match.
  const count = width * height;
  const keys = new Float32Array(count);
  const order = new Uint32Array(count);
  for (let p = 0; p < count; p++) {
    order[p] = p;
    const i = p * 4;
    keys[p] = pixels[i] * 0.5 + pixels[i + 1] * 0.39 + pixels[i + 2] * 0.11;
  }
  order.sort((a, b) => keys[a] - keys[b] || a - b);
  const field = new Uint8ClampedArray(pixels.length);
  for (let y = 0; y < height; y++) {
    const shift = Math.round(Math.sin(y / height * Math.PI * 3) * width * 0.13);
    for (let x = 0; x < width; x++) {
      const shifted = (x + shift + width) % width;
      const sourceIndex = order[y * width + shifted] * 4;
      const destination = (y * width + x) * 4;
      field[destination] = pixels[sourceIndex];
      field[destination + 1] = pixels[sourceIndex + 1];
      field[destination + 2] = pixels[sourceIndex + 2];
      field[destination + 3] = 255;
    }
  }
  return {
    source: canvasImage(field, width, height, 'Color field · shared-palette demo'),
    target: canvasImage(pixels, width, height, 'Orbital study · demo'),
  };
}
