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
export function looksSensitive(text: string): boolean {
  // Digits with spaces/dashes/dots between them still count: "123 456", "4111-1111".
  const squashed = text.replace(/(\d)[\s.\-]+(?=\d)/g, "$1");
  if (/\d{4,}/.test(squashed)) return true;
  if (/https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|co|ly|me|app|link|xyz|info|us|gg|to)\b/i.test(text)) return true;
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(text)) return true;
  return false;
}

/** Durations the phone may pick for auto-send. No "forever". */
export const AUTO_SEND_MINUTES = [15, 60, 480] as const;
