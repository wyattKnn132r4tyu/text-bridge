import { createClient } from "https://esm.sh/@supabase/supabase-js@2.120.0";

const $ = (id) => document.getElementById(id);
const status = (msg, isErr = false) => { $("status").textContent = msg; $("status").className = isErr ? "err" : "muted"; };

const { supabaseUrl, publishableKey } = window.TB_CONFIG ?? {};
const supabase = createClient(supabaseUrl, publishableKey, {
  auth: { flowType: "pkce", detectSessionInUrl: true, persistSession: true },
});

const params = new URLSearchParams(location.search);
const authorizationId = params.get("authorization_id");

async function main() {
  if (!authorizationId) return status("This page is opened by Claude during sign-in. There's nothing to do here on its own.");

  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    status("");
    $("login").hidden = false;
    $("login").onsubmit = async (e) => {
      e.preventDefault();
      // shouldCreateUser: false -> only the existing owner account can sign in.
      const { error } = await supabase.auth.signInWithOtp({
        email: $("email").value.trim(),
        options: { shouldCreateUser: false, emailRedirectTo: location.href },
      });
      if (error) return status(error.message, true);
      $("login").hidden = true;
      status("Check your email and tap the link. It will bring you back here.");
    };
    return;
  }

  const { data, error } = await supabase.auth.oauth.getAuthorizationDetails(authorizationId);
  if (error || !data) return status(error?.message ?? "That sign-in request expired. Start again from Claude.", true);
  if (!("authorization_id" in data)) return location.replace(data.redirect_url); // already approved before

  status("");
  $("client").textContent = data.client?.name || "An app";
  $("redirect").textContent = data.redirect_uri ?? "";
  $("consent").hidden = false;

  const decide = async (approve) => {
    $("approve").disabled = $("deny").disabled = true;
    const fn = approve ? supabase.auth.oauth.approveAuthorization : supabase.auth.oauth.denyAuthorization;
    const { data: d, error: e } = await fn.call(supabase.auth.oauth, authorizationId);
    if (e) { status(e.message, true); $("approve").disabled = $("deny").disabled = false; return; }
    location.replace(d.redirect_url);
  };
  $("approve").onclick = () => decide(true);
  $("deny").onclick = () => decide(false);
}

main().catch((e) => status(String(e?.message ?? e), true));
