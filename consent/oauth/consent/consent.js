import { createClient } from "https://esm.sh/@supabase/supabase-js@2.120.0";

const $ = (id) => document.getElementById(id);
const status = (msg, isErr = false) => { $("status").textContent = msg; $("status").className = isErr ? "err" : "muted"; };

const { supabaseUrl, publishableKey } = window.TB_CONFIG ?? {};
const supabase = createClient(supabaseUrl, publishableKey, {
  // Implicit, not PKCE: the email link is often opened in a different browser than
  // the one that asked for it (Claude app vs Gmail's browser, laptop vs phone). PKCE
  // keeps half the secret in the first browser, so the link silently fails anywhere
  // else. With implicit the link carries the session itself and works wherever it opens.
  auth: { flowType: "implicit", detectSessionInUrl: true, persistSession: true },
});

const params = new URLSearchParams(location.search);
const authorizationId = params.get("authorization_id");

async function main() {
  if (!authorizationId) return status("This page is opened by Claude during sign-in. There's nothing to do here on its own.");

  // A dead email link comes back as #error=...&error_code=otp_expired. Without this the page
  // just showed the email form again, which looks like an endless login loop.
  const hash = new URLSearchParams(location.hash.slice(1));
  const linkError = hash.get("error_description") || params.get("error_description");
  const linkErrorCode = hash.get("error_code") || params.get("error_code");

  const { data: { session } } = await supabase.auth.getSession();
  // Drop the login tokens (or the error) from the address bar once they've been read.
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  if (!session) {
    status(
      linkError
        ? (linkErrorCode === "otp_expired"
          ? "That sign-in link was already used or expired. Email apps sometimes open links on their own, which uses them up. " +
            "Ask for a new one below and tap it once."
          : `Sign-in didn't work: ${linkError}. Ask for a new link below.`)
        : "",
      !!linkError,
    );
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
