// Quoted text in an error is usually the user's own content echoed back. This scanner finds it
// in one pass (no regex backtracking): straight, smart and low-9 quotes, guillemets, CJK
// brackets and backticks; an apostrophe inside a quote (it's) does not end it; an escaped quote
// (\") does not end it; a quote may span lines; a quote that never closes runs to the end of
// its line. An apostrophe inside a word (doesn't) is not a quote.

const PAIRS: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  "`": "`",
  "“": "”", // “ ”
  "‘": "’", // ‘ ’
  "„": "“", // „ “
  "‚": "‘", // ‚ ‘
  "«": "»", // « »
  "‹": "›", // ‹ ›
  "「": "」", // 「 」
  "『": "』", // 『 』
  "【": "】", // 【 】
  "〈": "〉", // 〈 〉
  "《": "》", // 《 》
  "＂": "＂", // ＂
};
/** Some writers close „ and ‚ with the right-hand marks instead. */
const ALSO_CLOSES: Readonly<Record<string, string>> = { "„": "”", "‚": "’" };
const STRAIGHT = new Set(['"', "'", "`", "＂"]);
const WORD = /[\p{L}\p{N}_]/u;
/** The longest quote looked for; anything longer runs to the end of its line instead. */
const MAX_QUOTE = 1000;

function isWord(ch: string | undefined): boolean {
  return ch !== undefined && WORD.test(ch);
}

function isEscaped(text: string, at: number): boolean {
  let n = 0;
  for (let i = at - 1; i >= 0 && text[i] === "\\"; i -= 1) n += 1;
  return n % 2 === 1;
}

/** Where the quote opened at `open` closes (the index of the closing mark), or -1. An escaped opener (\") closes only on an escaped quote. */
function closeOf(text: string, open: number, escapedOpen: boolean): number {
  const opener = text[open]!;
  const closers = new Set([PAIRS[opener]!, ...(ALSO_CLOSES[opener] ? [ALSO_CLOSES[opener]] : [])]);
  const limit = Math.min(text.length, open + 1 + MAX_QUOTE);
  for (let i = open + 1; i < limit; i += 1) {
    const ch = text[i]!;
    if (!closers.has(ch) || isEscaped(text, i) !== escapedOpen) continue;
    // A straight closing quote must end a word: 'it's broken' closes after "broken", not "it".
    if (STRAIGHT.has(ch) && isWord(text[i + 1])) continue;
    return i;
  }
  return -1;
}

/** The text with every quoted span (marks included) replaced by `placeholder`. */
export function replaceQuoted(text: string, placeholder: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    // A straight quote opens only at the start of a word; an escaped one (\") opens too.
    const opens = PAIRS[ch] !== undefined && !(STRAIGHT.has(ch) && isWord(text[i - 1]));
    if (!opens) {
      out += ch;
      i += 1;
      continue;
    }
    const escapedOpen = isEscaped(text, i);
    const close = closeOf(text, i, escapedOpen);
    // An escaped quote's backslash goes with it.
    if (escapedOpen) out = out.slice(0, -1);
    if (close >= 0) {
      out += placeholder;
      i = close + 1;
      continue;
    }
    // Never closed: hide the rest of the line.
    const eol = text.indexOf("\n", i);
    out += placeholder;
    i = eol < 0 ? text.length : eol;
  }
  return out;
}
