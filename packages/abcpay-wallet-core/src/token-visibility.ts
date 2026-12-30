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
 * Tickers and names are shown only for tokens the user enabled in Settings.
 * Unenabled tokens show an abbreviated token id so a lookalike ticker cannot
 * impersonate a trusted asset.
 */
export function historyTokenLabel(
  token: { tokenId: string; ticker?: string; name?: string },
  settings: TokenVisibilitySettings
): string {
  if (!isTokenVisible(settings, token.tokenId)) {
    return abbreviateTokenId(token.tokenId);
  }
  return token.ticker || token.name || abbreviateTokenId(token.tokenId);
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
