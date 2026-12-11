// Wakes the phone through Firebase Cloud Messaging (HTTP v1 API).
//
// The push carries no text, no number, nothing but "check your outbox". The phone then
// fetches the details from ingest over TLS. So Google only ever learns "something happened".
//
// Secret: TB_FCM_SERVICE_ACCOUNT = the whole service-account JSON file from Firebase
// (Project settings > Service accounts > Generate new private key). See docs/SENDING-SETUP.md.

import { b64decode, b64encode } from "./crypto.ts";

export type PokeResult = "ok" | "unregistered" | "error";

export interface Pusher {
  /** Tell the phone to check its outbox. Never throws. */
  poke(token: string): Promise<PokeResult>;
}

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const enc = new TextEncoder();

const b64url = (bytes: Uint8Array) => b64encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function pemToDer(pem: string): Uint8Array<ArrayBuffer> {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  return b64decode(body);
}

export function parseServiceAccount(raw: string): ServiceAccount {
  let sa: Partial<ServiceAccount>;
  try {
    sa = JSON.parse(raw);
  } catch {
    throw new Error("TB_FCM_SERVICE_ACCOUNT is not valid JSON. Paste the whole file Firebase gave you.");
  }
  for (const k of ["project_id", "client_email", "private_key"] as const) {
    if (typeof sa[k] !== "string" || !sa[k]) throw new Error(`TB_FCM_SERVICE_ACCOUNT is missing ${k}`);
  }
  return sa as ServiceAccount;
}

export function createFcmPusher(sa: ServiceAccount, fetchFn: typeof fetch = fetch): Pusher {
  const tokenUri = sa.token_uri ?? "https://oauth2.googleapis.com/token";
  let key: Promise<CryptoKey> | null = null;
  let cached: { token: string; expiresAt: number } | null = null;

  async function signedJwt(): Promise<string> {
    key ??= crypto.subtle.importKey(
      "pkcs8",
      pemToDer(sa.private_key),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const iat = Math.floor(Date.now() / 1000);
    const header = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
    const claims = b64url(
      enc.encode(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: tokenUri, iat, exp: iat + 3600 })),
    );
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await key, enc.encode(`${header}.${claims}`));
    return `${header}.${claims}.${b64url(new Uint8Array(sig))}`;
  }

  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
    const res = await fetchFn(tokenUri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: await signedJwt() }),
    });
    if (!res.ok) throw new Error(`Google token exchange failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
    const body = await res.json() as { access_token: string; expires_in?: number };
    cached = { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
    return cached.token;
  }

  return {
    async poke(token) {
      try {
        const res = await fetchFn(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`, {
          method: "POST",
          headers: { authorization: `Bearer ${await accessToken()}`, "content-type": "application/json" },
          body: JSON.stringify({
            message: {
              token,
              data: { kind: "outbox" },
              // High priority so a sleeping phone wakes up for it; drop it after an hour.
              android: { priority: "HIGH", ttl: "3600s" },
            },
          }),
        });
        const text = await res.text();
        if (res.ok) return "ok";
        // The app was uninstalled or its token rotated: the phone re-registers on next launch.
        if (res.status === 404 || text.includes("UNREGISTERED")) return "unregistered";
        console.error("FCM send failed", res.status, text.slice(0, 300));
        return "error";
      } catch (e) {
        console.error("FCM send failed", e);
        return "error";
      }
    },
  };
}
