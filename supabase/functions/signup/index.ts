import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const DOMAIN = "users.selfcare.invalid";
const ALPHA = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const TAKEN = "That username is taken. Try another one.";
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

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  let username = "", password = "", display = "";
  try {
    const b = await req.json();
    username = String(b.username ?? "").trim().toLowerCase();
    password = String(b.password ?? "");
    display = String(b.display_name ?? "").trim().slice(0, 30);
  } catch {
    return reply({ error: "Bad request" }, 400);
  }
  if (!/^[a-z0-9_]{3,20}$/.test(username)) return reply({ error: "Usernames are 3 to 20 letters, numbers or _ (no spaces)." }, 400);
  if (password.length < 8 || password.length > 72) return reply({ error: "Password must be 8 to 72 characters." }, 400);
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: rsv } = await admin.from("reserved_names").select("username").eq("username", username).maybeSingle();
  if (rsv) return reply({ error: TAKEN }, 400);
  const { data, error } = await admin.auth.admin.createUser({
    email: `${username}@${DOMAIN}`,
    password,
    email_confirm: true,
    user_metadata: { username, display_name: display || username },
  });
  if (error || !data?.user) {
    const taken = /already|registered|exists/i.test(error?.message ?? "");
    console.error("signup failed", error?.message);
    return reply({ error: taken ? TAKEN : "Could not create the account. Please try again." }, 400);
  }
  const recovery = newCode();
  const { error: rErr } = await admin.from("recovery").upsert({ user_id: data.user.id, username, hash: await hashCode(recovery), fails: 0, locked_until: null, updated_at: new Date().toISOString() });
  if (rErr) {
    console.error("recovery save failed", rErr.message);
    return reply({ ok: true, recovery: null });
  }
  return reply({ ok: true, recovery });
});
