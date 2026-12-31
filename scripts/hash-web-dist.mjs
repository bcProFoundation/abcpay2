#!/usr/bin/env node
/**
 * Write a sha256sum-compatible manifest for a built web dist directory.
 *
 * Usage:
 *   node scripts/hash-web-dist.mjs <dist-dir> <SHA256SUMS-out>
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const distDir = path.resolve(process.argv[2] ?? '');
const outFile = path.resolve(process.argv[3] ?? '');

if (!process.argv[2] || !process.argv[3]) {
  console.error('usage: node scripts/hash-web-dist.mjs <dist-dir> <SHA256SUMS-out>');
  process.exit(2);
}

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full)));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

const info = await stat(distDir);
if (!info.isDirectory()) {
  console.error(`${distDir} is not a directory`);
  process.exit(1);
}

const files = (await walk(distDir)).sort((a, b) => a.localeCompare(b));
if (files.length === 0) {
  console.error(`${distDir} contains no files`);
  process.exit(1);
}

const lines = [];
for (const file of files) {
  const relative = path.relative(distDir, file).split(path.sep).join('/');
  if (relative.startsWith('../') || path.isAbsolute(relative)) {
    console.error(`refusing path outside dist: ${relative}`);
    process.exit(1);
  }
  const hash = createHash('sha256').update(await readFile(file)).digest('hex');
  lines.push(`${hash}  ${relative}`);
}

await writeFile(outFile, `${lines.join('\n')}\n`);
console.log(`wrote ${lines.length} hashes to ${outFile}`);
