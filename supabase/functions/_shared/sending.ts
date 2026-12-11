// Small, pure pieces of the sending path, shared by mcp and ingest.

export const MAX_SEND_CHARS = 1000;

/**
 * Content check for auto-send. Anything that looks like it could be a one-time code,
 * a door code, an account number, a link or an email address needs a tap, even in
 * auto mode. This is what stops "text Dad the code from the bank" style tricks hidden
 * in someone's message from going out on their own.
 *
 * False positives are cheap (Wyatt gets a notification and taps), so it errs wide.
 */
const TLDS = "com|net|org|io|co|ly|me|app|link|xyz|info|us|gg|to|ru|cn|tk|ml|ga|cf|top|site|online|shop|store|live|" +
  "dev|ai|sh|cc|biz|click|page|gl|is|be|de|uk|ca|tv|fm|so|vip|win|lat|icu|mobi|club|zip|mov|edu|gov";
const LINK = new RegExp(`\\b[\\p{L}\\p{N}-]+\\.(${TLDS})\\b`, "iu");
const SPOKEN_LINK = new RegExp(`\\b(dot|d0t)\\s*(${TLDS})\\b`, "i");

export function looksSensitive(raw: string): boolean {
  // Undo the usual disguises first: fullwidth digits/letters (NFKC), digits from other
  // scripts (any \p{Nd} counts as a digit), and invisible characters between characters
  // (zero-width spaces/joiners, bidi marks, soft hyphens).
  const text = raw.normalize("NFKC").replace(/[\p{Cf}͏ᅟᅠㅤ]/gu, "").replace(/\p{Nd}/gu, (d) =>
    /[0-9]/.test(d) ? d : "0"
  );

  // Digits with spaces/dashes/dots/commas/underscores/stars between them still count:
  // "123 456", "4111-1111", "1,2,3,4".
  const squashed = text.replace(/(\d)[\s.,_*#\-]+(?=\d)/g, "$1");
  if (/\d{4,}/.test(squashed)) return true;
  // Spelled-out codes: "one two three four".
  if (/(\b(zero|oh|one|two|three|four|five|six|seven|eight|nine)\b[\s,.-]*){4,}/i.test(text)) return true;

  // Links: any scheme, www., word.tld (also "evil . ru"), "dot com", t.me.
  if (/\b[a-z][a-z0-9+.-]*:\/\/|www\./i.test(text)) return true;
  if (LINK.test(text.replace(/\s*\.\s*/g, "."))) return true;
  if (SPOKEN_LINK.test(text)) return true;
  // Emails, also "me (at) mail.com".
  if (/[^\s@]+\s*(@|\(at\)|\[at\])\s*[^\s@]+\.[^\s@]+/i.test(text)) return true;
  return false;
}

/** Durations the phone may pick for auto-send. No "forever". */
export const AUTO_SEND_MINUTES = [15, 60, 480] as const;
