import { pipeline } from "npm:@supabase/middleware@1.0.0";
import { withOAuthProtectedResource, withSupabase } from "npm:@supabase/server@1.10.0";
import { createMcpHandler } from "npm:@modelcontextprotocol/server@2.5.0";
import { type Keyring, loadKeyring } from "../_shared/crypto.ts";
import { supabaseReadStore } from "../_shared/store.ts";
import { supabaseCallReadStore } from "../_shared/calls_store.ts";
import { buildServer } from "./tools.ts";

let keyring: Promise<Keyring> | null = null;

export default {
  fetch: pipeline(
    // 1) Answers OAuth discovery and adds WWW-Authenticate to 401s, so Claude
    //    can find the login page on its own. Must run before the auth gate.
    // 2) Rejects anything without a valid user JWT (checked against the project's
    //    JWKS, which is why the project needs an asymmetric signing key).
    [withOAuthProtectedResource(), withSupabase({ auth: "user" })],
    async (req, { supabase, userClaims }) => {
      // Single-user bridge: even with a valid login, only the owner gets in.
      // RLS would already return nothing for anyone else; this makes it explicit.
      const owner = Deno.env.get("TB_OWNER_USER_ID");
      if (!owner || userClaims?.id !== owner) {
        return Response.json({ error: "forbidden" }, { status: 403 });
      }
      // Cache the keyring, but not a failure: otherwise one bad secret read would
      // break this isolate until it's recycled, even after the secret is fixed.
      keyring ??= loadKeyring((n) => Deno.env.get(n)).catch((e) => {
        keyring = null;
        throw e;
      });
      const ring = await keyring;
      const handler = createMcpHandler(
        () =>
          buildServer({
            store: supabaseReadStore(supabase),
            keyring: ring,
            defaultRegion: Deno.env.get("TB_DEFAULT_REGION") ?? "US",
            timeZone: Deno.env.get("TB_TIMEZONE") ?? "America/New_York",
            calls: supabaseCallReadStore(supabase),
            playBaseUrl: `${Deno.env.get("SUPABASE_URL")}/functions/v1/calls/play`,
            ownerId: owner,
          }),
        { onerror: (error: unknown) => console.error("MCP request failed", error) },
      );
      return handler.fetch(req);
    },
  ),
};
