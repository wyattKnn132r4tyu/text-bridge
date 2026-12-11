import { withSupabase } from "npm:@supabase/server@1.10.0";
import { loadKeyring } from "../_shared/crypto.ts";
import { supabaseWriteStore } from "../_shared/store.ts";
import { purgeCalls } from "../_shared/calls_store.ts";
import { createIngestHandler } from "./handler.ts";

function required(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`missing function secret ${name}`);
  return v;
}

// Built once per isolate. A missing secret fails the first request loudly.
let handler: ((req: Request) => Promise<Response>) | null = null;

export default {
  // auth: 'none' because the phone authenticates with its own device token
  // (checked in the handler); we only want withSupabase for the admin client.
  fetch: withSupabase({ auth: "none", cors: false }, async (req, ctx) => {
    if (!handler) {
      const owner = required("TB_OWNER_USER_ID");
      handler = createIngestHandler({
        store: supabaseWriteStore(ctx.supabaseAdmin),
        purgeCalls: (ids, hashes) => purgeCalls(ctx.supabaseAdmin, owner, ids, hashes),
        keyring: await loadKeyring((n) => Deno.env.get(n)),
        ownerId: owner,
        deviceTokenSha256: required("TB_DEVICE_TOKEN_SHA256"),
        defaultRegion: Deno.env.get("TB_DEFAULT_REGION") ?? "US",
      });
    }
    return handler(req);
  }),
};
