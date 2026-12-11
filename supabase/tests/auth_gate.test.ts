// Runs the real MCP entry point (OAuth discovery + JWT gate + owner check)
// with a locally generated ES256 signing key standing in for the project's JWKS.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { exportJWK, generateKeyPair, SignJWT } from "npm:jose@6";
import { key } from "./helpers.ts";

const OWNER = "11111111-1111-1111-1111-111111111111";
const ORIGIN = "https://abcdefghijklmnop.supabase.co";

const { publicKey, privateKey } = await generateKeyPair("ES256");
const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "ES256", use: "sig" };
const attacker = await generateKeyPair("ES256");

const env: Record<string, string> = {
  SUPABASE_URL: ORIGIN,
  SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: "sb_publishable_test" }),
  SUPABASE_SECRET_KEYS: JSON.stringify({ default: "sb_secret_test" }),
  SUPABASE_JWKS: JSON.stringify({ keys: [jwk] }),
  SUPABASE_FUNCTION_SLUG: "mcp",
  SB_EXECUTION_ID: crypto.randomUUID(),
  TB_OWNER_USER_ID: OWNER,
  TB_KEY_VERSION: "1",
  TB_AES_KEY_1: key(),
  TB_PEPPER_1: key(),
};
for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);

const { default: mcp } = await import("../functions/mcp/index.ts");

async function token(sub: string, signer = privateKey, kid = "test-key") {
  return await new SignJWT({ role: "authenticated", email: "w@example.com", client_id: "claude" })
    .setProtectedHeader({ alg: "ES256", kid })
    .setSubject(sub)
    .setAudience("authenticated")
    .setIssuer(`${ORIGIN}/auth/v1`)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(signer);
}

const listTools = (auth?: string) =>
  mcp.fetch(
    new Request(`${ORIGIN}/functions/v1/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        "x-forwarded-host": "abcdefghijklmnop.supabase.co",
        "x-forwarded-proto": "https",
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );

Deno.test("gate: discovery document points Claude at the project's auth server", async () => {
  const res = await mcp.fetch(
    new Request(`${ORIGIN}/functions/v1/mcp/.well-known/oauth-protected-resource`, {
      headers: { "x-forwarded-host": "abcdefghijklmnop.supabase.co", "x-forwarded-proto": "https" },
    }),
  );
  // Some versions serve it at {resource}/oauth-protected-resource instead; accept either.
  const res2 = res.status === 200 ? res : await mcp.fetch(
    new Request(`${ORIGIN}/functions/v1/mcp/oauth-protected-resource`, {
      headers: { "x-forwarded-host": "abcdefghijklmnop.supabase.co", "x-forwarded-proto": "https" },
    }),
  );
  if (res !== res2) await res.body?.cancel();
  assertEquals(res2.status, 200);
  const meta = await res2.json();
  assertEquals(meta.authorization_servers, [`${ORIGIN}/auth/v1`]);
  assertStringIncludes(meta.resource, "/functions/v1/mcp");
});

Deno.test("gate: no token -> 401 with a pointer to the login metadata", async () => {
  const res = await listTools();
  await res.body?.cancel();
  assertEquals(res.status, 401);
  assertStringIncludes(res.headers.get("www-authenticate") ?? "", "resource_metadata=");
});

Deno.test("gate: token signed by someone else's key -> 401", async () => {
  const res = await listTools(await token(OWNER, attacker.privateKey));
  await res.body?.cancel();
  assertEquals(res.status, 401);
});

Deno.test("gate: valid login that isn't the owner -> 403", async () => {
  const res = await listTools(await token("22222222-2222-2222-2222-222222222222"));
  await res.body?.cancel();
  assertEquals(res.status, 403);
});

Deno.test("gate: owner gets the tool list", async () => {
  const res = await listTools(await token(OWNER));
  assertEquals(res.status, 200);
  const raw = await res.text();
  const jsonText = raw.trim().startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  const names = JSON.parse(jsonText).result.tools.map((t: { name: string }) => t.name);
  assert(names.includes("get_conversation"));
});
