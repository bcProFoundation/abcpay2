# Web integrity

The public wallet at `https://v2.abcpay.cash` is a set of static files. A compromised web host can replace those files and serve malicious code to every visitor, even when the GitHub repository is unchanged. That is the failure mode of a host compromise: users receive whatever the server sends.

A checksum published by the same server does not help. The host can change the JavaScript and the checksum together. The expected hashes have to come from somewhere the wallet host does not control.

## What GitHub publishes

On every push to `main`, the [Web integrity](../.github/workflows/web-integrity.yml) workflow:

1. Builds the web app from the public source with Node 26, pnpm 9.10.0, and `VITE_API_URL=/cws/api`.
2. Writes `SHA256SUMS` for every file in the web `dist`.
3. Publishes `SHA256SUMS`, `BUILDINFO.txt`, and `abcpay-web-dist.tar.gz` on a GitHub release tagged `web-<commit>`.

Those release files are the reference copy. Production should serve that tarball, not a separate rebuild on the server.

## Check the live site

From a machine that can reach both GitHub and the wallet:

```bash
sha=$(git ls-remote https://github.com/bcProFoundation/abcpay2.git refs/heads/main | awk '{print $1}')
curl -fsSL -o SHA256SUMS \
  "https://github.com/bcProFoundation/abcpay2/releases/download/web-${sha}/SHA256SUMS"
node scripts/verify-web-dist.mjs --url https://v2.abcpay.cash --sums SHA256SUMS
```

The same check can read the release manifest directly:

```bash
node scripts/verify-web-dist.mjs --url https://v2.abcpay.cash \
  --sums-url "https://github.com/bcProFoundation/abcpay2/releases/download/web-${sha}/SHA256SUMS"
```

The checker downloads each published path from the live origin, hashes the bytes, and fails if any file differs. It also fails if `index.html` loads a same-origin script or stylesheet that is absent from the GitHub manifest.

The same comparison runs every hour in GitHub Actions. A failure means the live site does not match the latest `main` build: either production has not been updated yet, or the host is serving different files.

Settings also hashes the files the browser received and compares them with the GitHub `SHA256SUMS` for the latest `main` build. The wallet API fetches that GitHub manifest because the page CSP cannot load GitHub release assets directly. The Version row reports whether the server matches the GitHub build.

## Independent rebuild

The web build is deterministic for a given commit, lockfile, Node version, and `VITE_API_URL`. The JavaScript also embeds `git rev-parse HEAD`, so rebuild from a git checkout of that commit. A source archive without git metadata produces a different bundle. Anyone can rebuild from the public source and compare the result with the live site:

```bash
git clone https://github.com/bcProFoundation/abcpay2.git
cd abcpay2
git checkout <commit>
pnpm install --frozen-lockfile
VITE_API_URL=/cws/api pnpm --filter @bcpros/abcpay-models --filter @bcpros/abcpay-wallet-core --filter @bcpros/abcpay-web build
node scripts/hash-web-dist.mjs apps/abcpay-web/dist SHA256SUMS
node scripts/verify-web-dist.mjs --url https://v2.abcpay.cash --sums SHA256SUMS
```

## Limits

- The check covers files fetched from the origin. A service worker already installed in a browser can keep serving an older cached response until it updates.
- A host that returns clean files to the checker and different files to other visitors can evade a single vantage point. Independent checks from another network still use the GitHub manifest.
- This does not protect users if GitHub itself is compromised. The repository and the release are what the check trusts.
