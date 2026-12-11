import { withSupabase } from "npm:@supabase/server@1.10.0";
import { loadKeyring } from "../_shared/crypto.ts";
import { supabaseCallWriteStore } from "../_shared/calls_store.ts";
import { createCallsHandler } from "./handler.ts";

function required(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`missing function secret ${name}`);
  return v;
}

let handler: ((req: Request) => Promise<Response>) | null = null;

export default {
  // auth: 'none' because the PC authenticates with its own token (checked in the
  // handler) and /play uses a signed link; withSupabase is only for the admin client.
  fetch: withSupabase({ auth: "none", cors: false }, async (req, ctx) => {
    if (!handler) {
      handler = createCallsHandler({
        store: supabaseCallWriteStore(ctx.supabaseAdmin),
        keyring: await loadKeyring((n) => Deno.env.get(n)),
        ownerId: required("TB_OWNER_USER_ID"),
        pcTokenSha256: required("TB_PC_TOKEN_SHA256"),
        defaultRegion: Deno.env.get("TB_DEFAULT_REGION") ?? "US",
        retentionDays: Number(Deno.env.get("TB_CALL_RETENTION_DAYS") ?? "90"),
      });
    }
    return handler(req);
  }),
};
