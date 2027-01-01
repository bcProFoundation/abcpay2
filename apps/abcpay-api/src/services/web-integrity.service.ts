const REPO = 'bcProFoundation/abcpay2';
const COMMIT_RE = /^[0-9a-f]{40}$/;

export interface GitHubWebBuild {
  commit: string;
  sums: string;
  buildInfo: string;
  source: string;
}

function isGitHubHost(hostname: string): boolean {
  return (
    hostname === 'github.com' ||
    hostname.endsWith('.github.com') ||
    hostname.endsWith('.githubusercontent.com')
  );
}

async function fetchGitHubText(url: string): Promise<string> {
  let current = new URL(url);
  if (current.protocol !== 'https:' || !isGitHubHost(current.hostname)) {
    throw new Error('GitHub build URL must stay on GitHub');
  }

  for (let hop = 0; hop < 5; hop += 1) {
    const response = await fetch(current, {
      redirect: 'manual',
      headers: { 'cache-control': 'no-cache', pragma: 'no-cache', Accept: 'text/plain,*/*' }
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error('GitHub build redirected without a Location header');
      const next = new URL(location, current);
      if (next.protocol !== 'https:' || !isGitHubHost(next.hostname)) {
        throw new Error('GitHub build redirect left GitHub');
      }
      current = next;
      continue;
    }
    if (!response.ok) {
      throw new Error(`GitHub build returned HTTP ${response.status}`);
    }
    return await response.text();
  }

  throw new Error('GitHub build download exceeded the redirect limit');
}

export async function resolveGitHubWebCommit(requested?: string): Promise<string> {
  const commit = requested?.trim().toLowerCase() ?? '';
  if (commit) {
    if (!COMMIT_RE.test(commit)) throw new Error('commit must be a 40-character git SHA');
    return commit;
  }

  const response = await fetch(`https://api.github.com/repos/${REPO}/commits/main`, {
    headers: { Accept: 'application/vnd.github+json', 'cache-control': 'no-cache' }
  });
  if (!response.ok) throw new Error(`GitHub main commit returned HTTP ${response.status}`);
  const body = (await response.json()) as { sha?: string };
  const sha = body.sha?.trim().toLowerCase() ?? '';
  if (!COMMIT_RE.test(sha)) throw new Error('GitHub main commit was missing');
  return sha;
}

export async function fetchGitHubWebBuild(requestedCommit?: string): Promise<GitHubWebBuild> {
  const commit = await resolveGitHubWebCommit(requestedCommit);
  const source = `https://github.com/${REPO}/releases/download/web-${commit}/SHA256SUMS`;
  const [sums, buildInfo] = await Promise.all([
    fetchGitHubText(source),
    fetchGitHubText(`https://github.com/${REPO}/releases/download/web-${commit}/BUILDINFO.txt`)
  ]);
  if (!/^[a-f0-9]{64} [ *]/m.test(sums)) throw new Error('GitHub SHA256SUMS was empty');
  return { commit, sums, buildInfo, source };
}
