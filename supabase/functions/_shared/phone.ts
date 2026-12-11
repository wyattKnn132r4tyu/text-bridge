import { type CountryCode, parsePhoneNumberFromString } from "npm:libphonenumber-js@1.13.18/max";

/**
 * Turn whatever the phone reports as a sender/recipient into one canonical key,
 * so "+1 (555) 123-4567", "5551234567" and "15551234567" all hash the same.
 *
 *   regular numbers   -> E.164, e.g. "+15551234567"
 *   short codes       -> "short:12345"   (bank / 2FA senders)
 *   alphanumeric IDs  -> "alpha:amazon"  (some carriers/services)
 *
 * Returns null for empty or junk input.
 */
export function normalizeAddress(raw: string, defaultRegion: string = "US"): string | null {
  const s = raw.trim();
  if (!s) return null;

  // Short codes: 3–8 digits, no country code. libphonenumber would happily
  // misread these as partial local numbers, so catch them first.
  const digitsOnly = s.replace(/[\s\-().]/g, "");
  if (/^\d{3,8}$/.test(digitsOnly)) return `short:${digitsOnly}`;

  if (/[a-z]/i.test(s) && !/^\+?[\d\s\-().]+$/.test(s)) {
    const alpha = s.toLowerCase().replace(/\s+/g, " ").slice(0, 64);
    return `alpha:${alpha}`;
  }

  // "00" international prefix -> "+"
  const prepared = digitsOnly.startsWith("00") ? `+${digitsOnly.slice(2)}` : s;
  const parsed = parsePhoneNumberFromString(prepared, defaultRegion.toUpperCase() as CountryCode);
  if (parsed && parsed.isPossible()) return parsed.number;

  return null;
}
