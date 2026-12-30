import type { TokenBalance } from '@bcpros/abcpay-models';

/**
 * App-level token visibility. Tokens are hidden by default everywhere;
 * the user opts individual tokens in from Settings (per app, not per
 * account). Only tokenIds explicitly listed are shown.
 */
export interface TokenVisibilitySettings {
  visibleTokenIds: string[];
}

export const DEFAULT_TOKEN_VISIBILITY: TokenVisibilitySettings = { visibleTokenIds: [] };

export function isTokenVisible(settings: TokenVisibilitySettings, tokenId: string): boolean {
  const needle = tokenId.trim().toLowerCase();
  return settings.visibleTokenIds.some(id => id.trim().toLowerCase() === needle);
}

/** Short token id for UI. Full ids are long and easy to misread. */
export function abbreviateTokenId(tokenId: string, chars = 8): string {
  const id = tokenId.trim();
  if (id.length <= chars) return id;
  return `${id.slice(0, chars)}…`;
}

/**
 * History label for a token movement.
 * Enabled tokens show ticker or name. Disabled tokens lead with the abbreviated
 * token id, then the ticker in parentheses when one is known.
 */
export function historyTokenLabel(
  token: { tokenId: string; ticker?: string; name?: string },
  settings: TokenVisibilitySettings
): string {
  const id = abbreviateTokenId(token.tokenId);
  if (!isTokenVisible(settings, token.tokenId)) {
    const ticker = token.ticker?.trim();
    return ticker ? `${id} (${ticker})` : id;
  }
  return token.ticker || token.name || id;
}

export function visibleTokens<T extends Pick<TokenBalance, 'tokenId'>>(
  tokens: readonly T[],
  settings: TokenVisibilitySettings
): T[] {
  return tokens.filter(t => isTokenVisible(settings, t.tokenId));
}

export function hiddenTokenCount<T extends Pick<TokenBalance, 'tokenId'>>(
  tokens: readonly T[],
  settings: TokenVisibilitySettings
): number {
  return tokens.length - visibleTokens(tokens, settings).length;
}

export function withTokenVisibility(
  settings: TokenVisibilitySettings,
  tokenId: string,
  visible: boolean
): TokenVisibilitySettings {
  const next = new Set(settings.visibleTokenIds);
  if (visible) next.add(tokenId);
  else next.delete(tokenId);
  return { visibleTokenIds: [...next].sort() };
}
