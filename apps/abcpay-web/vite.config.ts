import { execSync } from 'node:child_process';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react-swc';
import tailwindcss from '@tailwindcss/vite';
import { nodePolyfills } from 'vite-plugin-node-polyfills';

/** Full commit baked into the web bundle so Settings can show what is running. */
function buildCommit(): string {
  try {
    const sha = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim().toLowerCase();
    if (/^[0-9a-f]{40}$/.test(sha)) return sha;
  } catch {
    // Source archives have no git metadata.
  }
  const fromEnv = (process.env.ABCPAY_COMMIT || process.env.GITHUB_SHA || '').trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(fromEnv) ? fromEnv : '';
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    nodePolyfills({
      include: ['buffer', 'process', 'events', 'stream', 'util', 'crypto']
    })
  ],
  server: {
    port: 5173,
    host: true,
    proxy: {
      '/cws': {
        target: 'http://localhost:3232',
        changeOrigin: true
      },
      '/bws': {
        target: 'http://localhost:3232',
        changeOrigin: true
      },
      // Same-origin Cashtab icons (Brave blocks third-party icons.etokens.cash).
      '/token-icons': {
        target: 'https://icons.etokens.cash',
        changeOrigin: true,
        secure: true,
        rewrite: path => path.replace(/^\/token-icons/, '')
      }
    }
  },
  define: {
    global: 'globalThis',
    __ABCPAY_COMMIT__: JSON.stringify(buildCommit())
  }
});
