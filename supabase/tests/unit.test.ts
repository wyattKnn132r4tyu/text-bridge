import { assert, assertEquals, assertNotEquals, assertRejects } from "jsr:@std/assert@1";
import { aad, b64encode, decrypt, encrypt, hashWith, loadKeyring, tokenMatches } from "../functions/_shared/crypto.ts";
import { normalizeAddress } from "../functions/_shared/phone.ts";

import { key, testEnv } from "./helpers.ts";

Deno.test("normalize: the same US number in every format maps to one E.164 value", () => {
  for (const raw of ["+15551234567", "5551234567", "15551234567", "(555) 123-4567", "+1 555-123-4567", "001 555 123 4567"]) {
    assertEquals(normalizeAddress(raw, "US"), "+15551234567", raw);
  }
});

Deno.test("normalize: foreign numbers, short codes, alphanumeric senders, junk", () => {
  assertEquals(normalizeAddress("+44 20 7946 0958", "US"), "+442079460958");
  assertEquals(normalizeAddress("020 7946 0958", "GB"), "+442079460958");
  assertEquals(normalizeAddress("72975", "US"), "short:72975");
  assertEquals(normalizeAddress("Amazon", "US"), "alpha:amazon");
  assertEquals(normalizeAddress("", "US"), null);
  assertEquals(normalizeAddress("   ", "US"), null);
  assertEquals(normalizeAddress("+1", "US"), null);
});

Deno.test("hash: keyed, deterministic, and differs per pepper", async () => {
  const a = await loadKeyring(testEnv());
  const b = await loadKeyring(testEnv());
  const h1 = await hashWith(a, 1, "+15551234567");
  assertEquals(h1, await hashWith(a, 1, "+15551234567"));
  assertEquals(h1.length, 64);
  // Different pepper -> different hash, so a leaked DB can't be matched against a
  // precomputed table of all phone numbers without the pepper.
  assertNotEquals(h1, await hashWith(b, 1, "+15551234567"));
});

Deno.test("encrypt: round trip, fresh IV each time, and AAD binds to the row", async () => {
  const ring = await loadKeyring(testEnv());
  const x = await encrypt(ring, "see you at 7 🍕", aad.messageBody("c1", "sms:1"));
  const y = await encrypt(ring, "see you at 7 🍕", aad.messageBody("c1", "sms:1"));
  assertNotEquals(x.data, y.data);
  assertEquals(x.version, 1);
  assertEquals(await decrypt(ring, x.data, 1, aad.messageBody("c1", "sms:1")), "see you at 7 🍕");
  // Same ciphertext moved to another contact's row must not decrypt.
  await assertRejects(() => decrypt(ring, x.data, 1, aad.messageBody("c2", "sms:1")));
  // Tampered ciphertext must not decrypt.
  const bad = x.data.slice(0, -4) + (x.data.endsWith("AAAA") ? "BBBB" : "AAAA");
  await assertRejects(() => decrypt(ring, bad, 1, aad.messageBody("c1", "sms:1")));
});

Deno.test("keyring: old versions still decrypt after rotation, new writes use the new key", async () => {
  const k1 = key(), p1 = key();
  const v1 = await loadKeyring(testEnv({ TB_AES_KEY_1: k1, TB_PEPPER_1: p1 }));
  const old = await encrypt(v1, "hello", "a");
  const v2 = await loadKeyring(
    testEnv({ TB_KEY_VERSION: "2", TB_AES_KEY_1: k1, TB_PEPPER_1: p1, TB_AES_KEY_2: key(), TB_PEPPER_2: key() }),
  );
  assertEquals(await decrypt(v2, old.data, old.version, "a"), "hello");
  assertEquals((await encrypt(v2, "hi", "a")).version, 2);
});

Deno.test("keyring: refuses missing or wrong-size secrets", async () => {
  await assertRejects(() => loadKeyring((n) => ({ TB_KEY_VERSION: "1", TB_PEPPER_1: key() } as Record<string, string>)[n]));
  await assertRejects(() => loadKeyring(testEnv({ TB_AES_KEY_1: b64encode(new Uint8Array(16)) })));
});

Deno.test("device token compare", async () => {
  const sha = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"; // sha256("test")
  assert(await tokenMatches("test", sha));
  assert(!(await tokenMatches("test2", sha)));
  assert(!(await tokenMatches("", sha)));
});
