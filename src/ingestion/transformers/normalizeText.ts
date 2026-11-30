const ZERO_WIDTH_CHARACTERS = /[\u200B-\u200D\uFEFF]/g;
const NON_BREAKING_SPACES = /\u00A0/g;
const FORM_FEED_CHARACTERS = /\f/g;
const VERTICAL_WHITESPACE = /\r\n?|\u2028|\u2029/g;
const TRAILING_HORIZONTAL_WHITESPACE = /[ \t]+\n/g;
/** Two or more spaces or tabs after a non-blank character (indentation at the start of a line is kept). */
const REPEATED_INNER_WHITESPACE = /(\S)[ \t]{2,}/g;
const HYPHENATED_LINE_BREAK = /(\p{L})-\n(\p{L})/gu;
const EXCESSIVE_BLANK_LINES = /\n{3,}/g;

export type NormalizeTextOptions = {
  /** Join "infor-\nmation" into "information": right for PDF text broken at line ends, wrong for typed text ("e-\nmail"). */
  joinHyphenatedLineBreaks?: boolean;
};

/**
 * Cleans extracted text without changing its structure: Unicode forms, invisible characters, line endings, trailing
 * spaces, runs of spaces inside a line and more than one blank line. Line breaks and the indentation at the start of
 * a line (nested lists, code) are kept.
 */
export function normalizeText(text: string, options: NormalizeTextOptions = {}): string {
  let normalized = text
    .normalize("NFKC")
    .replace(NON_BREAKING_SPACES, " ")
    .replace(ZERO_WIDTH_CHARACTERS, "")
    .replace(FORM_FEED_CHARACTERS, "\n")
    .replace(VERTICAL_WHITESPACE, "\n");
  if (options.joinHyphenatedLineBreaks) normalized = normalized.replace(HYPHENATED_LINE_BREAK, "$1$2");
  return normalized
    .replace(TRAILING_HORIZONTAL_WHITESPACE, "\n")
    .replace(REPEATED_INNER_WHITESPACE, "$1 ")
    .replace(EXCESSIVE_BLANK_LINES, "\n\n")
    .replace(/^\n+|\s+$/g, "");
}
