// All crypto for Text bridge lives here, server side only. The phone does none.
//
// Keyring layout (function secrets, all base64 of 32 random bytes):
//   TB_KEY_VERSION=1           current version used for new writes
//   TB_AES_KEY_1=...           AES-256-GCM key, version 1
//   TB_PEPPER_1=...            HMAC-SHA256 pepper, version 1
// To rotate: add TB_AES_KEY_2 / TB_PEPPER_2, bump TB_KEY_VERSION, keep the old
// ones until every row has been re-encrypted (the key_version / hash_version
// columns say which rows still need it; the re-encrypt job isn't written yet).
// Reads and contact lookups already work across versions.

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface Keyring {
  current: number;
  aes: Map<number, CryptoKey>;
  pepper: Map<number, CryptoKey>;
}

export function b64encode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function b64decode(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function decodeKey(name: string, value: string): Uint8Array<ArrayBuffer> {
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = b64decode(value.trim());
  } catch {
    throw new Error(`${name} is not valid base64`);
  }
  if (raw.length !== 32) throw new Error(`${name} must be 32 bytes, got ${raw.length}`);
  return raw;
}

/** Build the keyring from env. Throws loudly on missing or malformed secrets. */
export async function loadKeyring(env: (name: string) => string | undefined): Promise<Keyring> {
  const current = Number(env("TB_KEY_VERSION") ?? "1");
  if (!Number.isInteger(current) || current < 1) throw new Error("TB_KEY_VERSION must be a positive integer");

  const aes = new Map<number, CryptoKey>();
  const pepper = new Map<number, CryptoKey>();
  for (let v = 1; v <= current; v++) {
    const a = env(`TB_AES_KEY_${v}`);
    const p = env(`TB_PEPPER_${v}`);
    if (a) {
      aes.set(v, await crypto.subtle.importKey("raw", decodeKey(`TB_AES_KEY_${v}`, a), "AES-GCM", false, ["encrypt", "decrypt"]));
    }
    if (p) {
      pepper.set(
        v,
        await crypto.subtle.importKey("raw", decodeKey(`TB_PEPPER_${v}`, p), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
      );
    }
  }
  if (!aes.has(current)) throw new Error(`TB_AES_KEY_${current} is missing`);
  if (!pepper.has(current)) throw new Error(`TB_PEPPER_${current} is missing`);
  return { current, aes, pepper };
}

/** HMAC-SHA256(pepper_v, value) as lowercase hex. */
export async function hashWith(ring: Keyring, version: number, value: string): Promise<string> {
  const key = ring.pepper.get(version);
  if (!key) throw new Error(`no pepper for version ${version}`);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(value));
  return hex(new Uint8Array(sig));
}

/** Hash under every pepper version we hold, newest first. Used for lookups during rotation. */
export async function allHashes(ring: Keyring, value: string): Promise<{ version: number; hash: string }[]> {
  const versions = [...ring.pepper.keys()].sort((a, b) => b - a);
  return Promise.all(versions.map(async (version) => ({ version, hash: await hashWith(ring, version, value) })));
}

/**
 * AES-256-GCM. Output is base64(iv || ciphertext||tag). `aad` binds the
 * ciphertext to the row it belongs to, so a ciphertext copied into another
 * row fails to decrypt instead of showing up under the wrong person.
 */
export async function encrypt(ring: Keyring, plaintext: string, aad: string): Promise<{ data: string; version: number }> {
  const version = ring.current;
  const key = ring.aes.get(version)!;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, enc.encode(plaintext)),
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return { data: b64encode(out), version };
}

export async function decrypt(ring: Keyring, data: string, version: number, aad: string): Promise<string> {
  const key = ring.aes.get(version);
  if (!key) throw new Error(`no AES key for version ${version}`);
  const raw = b64decode(data);
  if (raw.length < 12 + 16) throw new Error("ciphertext too short");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: enc.encode(aad) },
    key,
    raw.subarray(12),
  );
  return dec.decode(pt);
}

/** SHA-256 then constant-time compare, so token length and content don't leak through timing. */
export async function tokenMatches(presented: string, expectedSha256Hex: string): Promise<boolean> {
  const digest = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(presented))));
  const a = enc.encode(digest);
  const b = enc.encode(expectedSha256Hex.trim().toLowerCase());
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// AAD strings, kept in one place so ingest and mcp can't drift apart.
export const aad = {
  contactPhone: (phoneHash: string) => `tb:contact-phone:${phoneHash}`,
  contactName: (phoneHash: string) => `tb:contact-name:${phoneHash}`,
  messageBody: (contactId: string, deviceMsgId: string) => `tb:msg:${contactId}:${deviceMsgId}`,
};

// ---- Calls (call-twin) ----------------------------------------------------

/** AES-256-GCM over raw bytes (call recordings). Output: iv || ciphertext||tag. */
export async function encryptBytes(ring: Keyring, data: Uint8Array, aad: string): Promise<{ data: Uint8Array; version: number }> {
  const version = ring.current;
  const key = ring.aes.get(version)!;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, data as Uint8Array<ArrayBuffer>),
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return { data: out, version };
}

export async function decryptBytes(ring: Keyring, data: Uint8Array, version: number, aad: string): Promise<Uint8Array> {
  const key = ring.aes.get(version);
  if (!key) throw new Error(`no AES key for version ${version}`);
  if (data.length < 12 + 16) throw new Error("ciphertext too short");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: data.subarray(0, 12) as Uint8Array<ArrayBuffer>, additionalData: enc.encode(aad) },
    key,
    data.subarray(12) as Uint8Array<ArrayBuffer>,
  );
  return new Uint8Array(pt);
}

export const callAad = {
  caller: (callerHash: string) => `tb:call-caller:${callerHash}`,
  summary: (ownerId: string, callSid: string) => `tb:call-summary:${ownerId}:${callSid}`,
  transcript: (ownerId: string, callSid: string) => `tb:call-transcript:${ownerId}:${callSid}`,
  recording: (ownerId: string, callSid: string) => `tb:call-rec:${ownerId}:${callSid}`,
};

/**
 * Short-lived playback links. Stateless: the token is `callId.expiryUnix.version.mac`,
 * where mac = HMAC(pepper_version, "tb:play:<callId>:<expiry>"). Nothing to store,
 * nothing to clean up, and it dies on its own.
 */
export async function makePlayToken(ring: Keyring, callId: string, ttlSeconds: number, now = Date.now()): Promise<string> {
  const exp = Math.floor(now / 1000) + ttlSeconds;
  const mac = await hashWith(ring, ring.current, `tb:play:${callId}:${exp}`);
  return `${callId}.${exp}.${ring.current}.${mac}`;
}

/** Returns the call id if the token is genuine and unexpired, else null. */
export async function checkPlayToken(ring: Keyring, token: string, now = Date.now()): Promise<string | null> {
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [callId, expStr, verStr, mac] = parts;
  const exp = Number(expStr);
  const ver = Number(verStr);
  if (!/^[0-9a-f-]{36}$/.test(callId) || !Number.isInteger(exp) || !Number.isInteger(ver) || !ring.pepper.has(ver)) return null;
  if (exp < Math.floor(now / 1000)) return null;
  const want = await hashWith(ring, ver, `tb:play:${callId}:${exp}`);
  if (want.length !== mac.length) return null;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ mac.charCodeAt(i);
  return diff === 0 ? callId : null;
}
