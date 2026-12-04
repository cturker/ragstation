const MAX_QUERY_TOKENS = 32;
const MIN_TOKEN_LENGTH = 2;
const PREFIX_MIN_LENGTH = 3;

/**
 * Folds text to the form the keyword index stores and searches: lower case, no diacritics, Turkish dotted and
 * dotless i as plain i (İSTANBUL -> istanbul, çalışanları -> calisanlari).
 */
export function normalizeForKeywords(text: string): string {
  return text
    .replace(/[İI]/g, "i")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/ı/g, "i");
}

/**
 * Turns a question into an FTS5 MATCH expression: any of its words (OR), words of 3+ characters as prefixes.
 * Returns null when no usable word is left. Tokens hold only letters and digits, so quoting them is safe.
 */
export function buildKeywordQuery(question: string): string | null {
  const tokens = normalizeForKeywords(question).match(/[\p{L}\p{N}]+/gu) ?? [];
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const token of tokens) {
    if (token.length < MIN_TOKEN_LENGTH || seen.has(token)) continue;
    seen.add(token);
    parts.push(token.length >= PREFIX_MIN_LENGTH ? `"${token}"*` : `"${token}"`);
    if (parts.length >= MAX_QUERY_TOKENS) break;
  }
  return parts.length > 0 ? parts.join(" OR ") : null;
}
