import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPackageWithOptions } from '@electron/asar';

// Repo root = two levels up from build/tools/pack.mjs. Override with ASAR_SRC / ASAR_DEST if needed.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = process.env.ASAR_SRC || path.join(ROOT, 'build', 'asar-src');
const dest = process.env.ASAR_DEST || path.join(ROOT, 'build', 'app.asar');

await createPackageWithOptions(src, dest, { unpack: '{**/*.node,**/*.dylib,**/spawn-helper,**/github-mcp-server}' });
console.log('packed', dest);
