#!/usr/bin/env node
/**
 * Compare a live web origin with a SHA256SUMS manifest published outside that origin.
 *
 * The expected hashes must come from GitHub, or from a local rebuild of the public
 * source. A checksum file served by the wallet host cannot detect a compromised host.
 *
 * Usage:
 *   node scripts/verify-web-dist.mjs --url https://v2.abcpay.cash --sums SHA256SUMS
 *   node scripts/verify-web-dist.mjs --url https://v2.abcpay.cash --sums-url <github-url>
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

function usage() {
  console.error(
    'usage: node scripts/verify-web-dist.mjs --url <origin> (--sums <file> | --sums-url <url>)'
  );
  process.exit(2);
}

function arg(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

const origin = arg('--url');
const sumsFile = arg('--sums');
const sumsUrl = arg('--sums-url');
if (!origin || (!sumsFile && !sumsUrl) || (sumsFile && sumsUrl)) usage();

const base = new URL(origin);
if (base.pathname !== '/' || base.search || base.hash) {
  console.error('--url must be an origin, for example https://v2.abcpay.cash');
  process.exit(2);
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function parseSums(text) {
  const sums = new Map();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(/^([a-f0-9]{64}) [ *](.+)$/);
    if (!match) {
      throw new Error(`invalid SHA256SUMS line: ${raw}`);
    }
    const relative = match[2];
    if (relative.startsWith('/') || relative.includes('..') || relative.includes('\\')) {
      throw new Error(`unsafe path in SHA256SUMS: ${relative}`);
    }
    sums.set(relative, match[1]);
  }
  if (sums.size === 0) throw new Error('SHA256SUMS is empty');
  return sums;
}

function isGitHubHost(hostname) {
  return (
    hostname === 'github.com' ||
    hostname.endsWith('.github.com') ||
    hostname.endsWith('.githubusercontent.com')
  );
}

function fileUrl(originUrl, relative) {
  const encoded = relative
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
  return new URL(encoded, originUrl);
}

function manifestPathFromHtml(pathname) {
  return pathname
    .slice(1)
    .split('/')
    .map(segment => decodeURIComponent(segment))
    .join('/');
}

async function fetchBytes(url) {
  const response = await fetch(url, {
    redirect: 'error',
    headers: { 'cache-control': 'no-cache', pragma: 'no-cache' }
  });
  if (!response.ok) {
    throw new Error(`${url} returned HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function fetchGitHubManifest(url) {
  let current = new URL(url);
  if (current.protocol !== 'https:' || !isGitHubHost(current.hostname)) {
    throw new Error('--sums-url must be an https GitHub URL');
  }

  for (let hop = 0; hop < 5; hop += 1) {
    const response = await fetch(current, {
      redirect: 'manual',
      headers: { 'cache-control': 'no-cache', pragma: 'no-cache' }
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error(`${current} redirected without a Location header`);
      const next = new URL(location, current);
      if (next.protocol !== 'https:' || !isGitHubHost(next.hostname)) {
        throw new Error(`manifest redirect left GitHub: ${next.hostname}`);
      }
      current = next;
      continue;
    }
    if (!response.ok) {
      throw new Error(`${current} returned HTTP ${response.status}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  throw new Error('manifest download exceeded the redirect limit');
}

function assetPathsFromHtml(html) {
  const paths = new Set();
  const pattern = /\b(?:src|href)="(\/[^"]+)"/g;
  for (const match of html.matchAll(pattern)) {
    const pathname = match[1].split('?')[0];
    if (pathname.startsWith('//')) continue;
    paths.add(manifestPathFromHtml(pathname));
  }
  return paths;
}

let sumsText;
try {
  sumsText = sumsFile
    ? await readFile(sumsFile, 'utf8')
    : (await fetchGitHubManifest(sumsUrl)).toString('utf8');
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
let expected;
try {
  expected = parseSums(sumsText);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const failures = [];
const indexBytes = await fetchBytes(new URL('/', base));
const indexHash = sha256(indexBytes);
if (!expected.has('index.html')) {
  failures.push('SHA256SUMS is missing index.html');
} else if (expected.get('index.html') !== indexHash) {
  failures.push(`index.html hash mismatch: live ${indexHash}, expected ${expected.get('index.html')}`);
}

const html = indexBytes.toString('utf8');
for (const asset of assetPathsFromHtml(html)) {
  if (!expected.has(asset)) {
    failures.push(`live index.html loads ${asset}, which is not in the GitHub manifest`);
  }
}

for (const [relative, hash] of expected) {
  const url = fileUrl(base, relative);
  let live;
  try {
    live = sha256(await fetchBytes(url));
  } catch (error) {
    failures.push(`${relative}: ${error.message}`);
    continue;
  }
  if (live !== hash) {
    failures.push(`${relative} hash mismatch: live ${live}, expected ${hash}`);
  }
}

if (failures.length) {
  console.error(`web integrity check failed for ${base.origin}`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(`web integrity check passed for ${base.origin}`);
console.log(`checked ${expected.size} files against the published manifest`);
