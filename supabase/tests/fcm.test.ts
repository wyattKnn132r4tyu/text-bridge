// FCM HTTP v1 client against a fake Google: checks the signed JWT, the token cache,
// and that the push carries nothing but "check your outbox".
import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1";
import { b64decode, b64encode } from "../functions/_shared/crypto.ts";
import { createFcmPusher, parseServiceAccount } from "../functions/_shared/fcm.ts";

const pair = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
);
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
const pem = `-----BEGIN PRIVATE KEY-----\n${b64encode(pkcs8).match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
const sa = { project_id: "tb-test", client_email: "fcm@tb-test.iam.gserviceaccount.com", private_key: pem };

const unb64url = (s: string) => b64decode(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));

function fakeGoogle(sendStatus = 200, sendBody = "{}") {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url === "https://oauth2.googleapis.com/token") {
      return new Response(JSON.stringify({ access_token: "ya29.test", expires_in: 3600 }));
    }
    return new Response(sendBody, { status: sendStatus });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

Deno.test("fcm: signs a valid RS256 JWT, caches the access token, sends a content-free push", async () => {
  const g = fakeGoogle();
  const pusher = createFcmPusher(parseServiceAccount(JSON.stringify(sa)), g.fetchFn);
  assertEquals(await pusher.poke("device-1"), "ok");
  assertEquals(await pusher.poke("device-1"), "ok");
  assertEquals(g.calls.filter((c) => c.url.includes("oauth2")).length, 1, "token should be cached");

  const assertion = new URLSearchParams(String(g.calls[0].init.body)).get("assertion")!;
  const [h, c, s] = assertion.split(".");
  assert(
    await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, unb64url(s), new TextEncoder().encode(`${h}.${c}`)),
    "JWT signature must verify",
  );
  const claims = JSON.parse(new TextDecoder().decode(unb64url(c)));
  assertEquals(claims.iss, sa.client_email);
  assertEquals(claims.scope, "https://www.googleapis.com/auth/firebase.messaging");
  assertEquals(claims.exp - claims.iat, 3600);

  const send = g.calls[1];
  assertEquals(send.url, "https://fcm.googleapis.com/v1/projects/tb-test/messages:send");
  assertEquals((send.init.headers as Record<string, string>).authorization, "Bearer ya29.test");
  const msg = JSON.parse(String(send.init.body)).message;
  assertEquals(msg.token, "device-1");
  assertEquals(msg.data, { kind: "outbox" });
  assertEquals(msg.android.priority, "HIGH");
});

Deno.test("fcm: dead token -> unregistered, other failures -> error, never throws", async () => {
  const dead = createFcmPusher(
    sa,
    fakeGoogle(404, '{"error":{"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}').fetchFn,
  );
  assertEquals(await dead.poke("x"), "unregistered");
  const down = createFcmPusher(sa, fakeGoogle(503, "nope").fetchFn);
  assertEquals(await down.poke("x"), "error");
  const offline = createFcmPusher(sa, (() => Promise.reject(new Error("offline"))) as unknown as typeof fetch);
  assertEquals(await offline.poke("x"), "error");
});

Deno.test("fcm: clear errors for a bad service-account secret", () => {
  assertThrows(() => parseServiceAccount("not json"), Error, "not valid JSON");
  assertThrows(() => parseServiceAccount('{"project_id":"x"}'), Error, "client_email");
});
