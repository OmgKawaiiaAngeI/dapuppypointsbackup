import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const ALPHA = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function newCode(): string {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  const s = Array.from(b, (x) => ALPHA[x % ALPHA.length]).join("");
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}
async function hashCode(code: string): Promise<string> {
  const norm = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(norm));
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("");
}
const WRONG = "Wrong username or recovery code.";
const LOCKED = "Too many tries. Wait 15 minutes and try again.";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  let b: Record<string, unknown> = {};
  try { b = await req.json(); } catch { return reply({ error: "Bad request" }, 400); }
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const action = String(b.action ?? "");

  if (action === "new") {
    const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!jwt) return reply({ error: "Please sign in again." }, 401);
    const { data, error } = await admin.auth.getUser(jwt);
    if (error || !data?.user) return reply({ error: "Please sign in again." }, 401);
    const u = data.user;
    const username = String(u.user_metadata?.username ?? (u.email ?? "").split("@")[0]).toLowerCase();
    const recovery = newCode();
    const { error: e2 } = await admin.from("recovery").upsert({ user_id: u.id, username, hash: await hashCode(recovery), fails: 0, locked_until: null, updated_at: new Date().toISOString() });
    if (e2) { console.error(e2.message); return reply({ error: "Could not make a new code. Try again." }, 500); }
    return reply({ ok: true, recovery });
  }

  if (action === "reset") {
    const username = String(b.username ?? "").trim().toLowerCase();
    const code = String(b.code ?? "");
    const password = String(b.password ?? "");
    if (!/^[a-z0-9_]{3,20}$/.test(username) || code.replace(/[^A-Za-z0-9]/g, "").length !== 12) return reply({ error: WRONG }, 400);
    if (password.length < 8 || password.length > 72) return reply({ error: "New password must be 8 to 72 characters." }, 400);
    // Counts this try in one locked database step, so many guesses sent at once still hit the limit.
    const { data: rows, error } = await admin.rpc("recovery_try", { p_username: username });
    if (error) { console.error(error.message); return reply({ error: "Something went wrong. Try again." }, 500); }
    const row = Array.isArray(rows) ? rows[0] : rows;
    if (!row) return reply({ error: WRONG }, 400);
    if (!row.r_allowed) return reply({ error: LOCKED }, 429);
    if ((await hashCode(code)) !== row.r_hash) return reply({ error: WRONG }, 400);
    const { error: pErr } = await admin.auth.admin.updateUserById(row.r_user_id, { password });
    if (pErr) { console.error(pErr.message); return reply({ error: "Could not change the password. Try again." }, 500); }
    const recovery = newCode();
    await admin.from("recovery").update({ hash: await hashCode(recovery), fails: 0, locked_until: null, updated_at: new Date().toISOString() }).eq("user_id", row.r_user_id);
    return reply({ ok: true, recovery });
  }

  return reply({ error: "Unknown action" }, 400);
});
