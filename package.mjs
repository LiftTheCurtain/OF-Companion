#!/usr/bin/env node
/**
 * Builds the browser extension folders and packages each one into a
 * distributable ZIP under dist/.
 *
 * Run:  node package.mjs
 *
 * Output:
 *   dist/of-companion-chrome.zip    (load unpacked / upload to Chrome Web Store)
 *   dist/of-companion-firefox.zip   (load temporary add-on / sign for AMO)
 *
 * Both ZIPs are self-contained extension roots: the manifest sits at the ZIP
 * root (no wrapping folder), which is what Chrome and Firefox expect.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(root, 'dist');

// 1. Refresh chrome/ and firefox/ from shared/ first.
execFileSync(process.execPath, [path.join(root, 'build.mjs')], {
  stdio: 'inherit',
});

// 2. Package each extension root into a ZIP.
fs.mkdirSync(distDir, { recursive: true });

// Ship the LICENSE inside each package for distribution.
const licenseSrc = path.join(root, 'LICENSE');

const targets = [
  { dir: 'chrome', zip: 'of-companion-chrome.zip' },
  { dir: 'firefox', zip: 'of-companion-firefox.zip' },
];

for (const { dir, zip } of targets) {
  const srcDir = path.join(root, dir);
  const outFile = path.join(distDir, zip);
  if (fs.existsSync(licenseSrc)) {
    fs.copyFileSync(licenseSrc, path.join(srcDir, 'LICENSE'));
  }
  if (fs.existsSync(outFile)) fs.rmSync(outFile);
  // Zip the *contents* of the extension folder so manifest.json is at the root.
  // Exclude OS metadata so it never ships inside the store packages.
  execFileSync('zip', ['-r', '-X', outFile, '.', '-x', '.DS_Store', '-x', '*/.DS_Store'], {
    cwd: srcDir,
    stdio: 'inherit',
  });
  const size = fs.statSync(outFile).size;
  console.log(`packaged ${dir}/ -> dist/${zip} (${size} bytes)`);
}
