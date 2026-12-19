#!/usr/bin/env node
/**
 * Copies the shared content-script assets into each browser extension folder so
 * that chrome/ and firefox/ are self-contained, loadable extension roots.
 *
 * Run:  node build.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const shared = path.join(root, 'shared');
const targets = ['chrome', 'firefox'];

const files = ['interceptor.js', 'content.js', 'styles.css'];

for (const target of targets) {
  const destDir = path.join(root, target);
  fs.mkdirSync(destDir, { recursive: true });
  for (const file of files) {
    const src = path.join(shared, file);
    if (!fs.existsSync(src)) {
      console.error(`Missing shared asset: ${src}`);
      process.exitCode = 1;
      continue;
    }
    fs.copyFileSync(src, path.join(destDir, file));
    console.log(`copied shared/${file} -> ${target}/${file}`);
  }
}
