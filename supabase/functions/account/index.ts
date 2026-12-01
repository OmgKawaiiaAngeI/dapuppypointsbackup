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
const UN = /^[a-z0-9_]{3,20}$/;
const TAKEN = "That username is taken. Try another one.";
const FEEDBACK_EMAIL = "myappdata123@gmail.com";
const SITE = "https://puppy-points-petal2.vercel.app";
const RENAME_LIMIT = 5;
const SAVE_LIMIT = 5;

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const unOf = (u: { email?: string; user_metadata?: Record<string, unknown> }) =>
  String(u.user_metadata?.username ?? (u.email ?? "").split("@")[0]).toLowerCase();
const rid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-5);

async function isAdmin(uid: string) {
  const { data } = await admin.from("app_admin").select("user_id").eq("user_id", uid).maybeSingle();
  return !!data;
}
async function isStaff(uid: string) {
  const { data } = await admin.rpc("is_staff", { uid });
  return data === true;
}
async function findUser(username: string) {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const u = data.users.find((x) => (x.email ?? "").toLowerCase() === `${username}@${DOMAIN}`);
    if (u) return u;
    if (data.users.length < 1000) return null;
  }
  return null;
}

async function sendOut(title: string, label: string, myName: string, msg: string) {
  try {
    const r = await fetch(`https://formsubmit.co/ajax/${FEEDBACK_EMAIL}`, {
      method: "POST",
      signal: AbortSignal.timeout(20000),
      headers: { "Content-Type": "application/json", Accept: "application/json", Origin: SITE, Referer: SITE + "/" },
      body: JSON.stringify({ _subject: `Puppy Points: ${title}`, _template: "table", _captcha: "false", Type: label, From: "@" + myName, Message: msg }),
    });
    console.log("email", r.status, (await r.text()).slice(0, 300));
  } catch (e) { console.error("email failed", String(e)); }
  const { data: tok } = await admin.from("app_secrets").select("value").eq("key", "todoist_token").maybeSingle();
  if (tok?.value) {
    try {
      const r = await fetch("https://api.todoist.com/api/v1/tasks", {
        method: "POST",
        signal: AbortSignal.timeout(15000),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok.value}` },
        body: JSON.stringify({ content: title.slice(0, 200), description: msg }),
      });
      console.log("todoist", r.status);
    } catch (e) { console.error("todoist failed", String(e)); }
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  let b: Record<string, unknown> = {};
  try { b = await req.json(); } catch { return reply({ error: "Bad request" }, 400); }
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) return reply({ error: "Please sign in again." }, 401);
  const { data: ud, error: ue } = await admin.auth.getUser(jwt);
  if (ue || !ud?.user) return reply({ error: "Please sign in again." }, 401);
  const me = ud.user;
  const myName = unOf(me);
  const amAdmin = await isAdmin(me.id);
  const amStaff = amAdmin || await isStaff(me.id);
  const action = String(b.action ?? "");
  const left = async () => amStaff ? null : Math.max(0, RENAME_LIMIT - Number((await admin.rpc("rename_used", { uid: me.id })).data ?? 0));

  try {
    if (action === "whoami") return reply({ ok: true, admin: amAdmin, staff: amStaff, username: myName, renamesLeft: await left() });

    if (action === "rename") {
      const nu = String(b.username ?? "").trim().toLowerCase();
      if (!UN.test(nu)) return reply({ error: "Usernames are 3 to 20 letters, numbers or _ (no spaces)." }, 400);
      if (nu === myName) return reply({ ok: true, username: nu, renamesLeft: await left() });
      const { data: rsv } = await admin.from("reserved_names").select("username,owner").eq("username", nu).maybeSingle();
      if (rsv && rsv.owner !== me.id) return reply({ error: TAKEN }, 400);
      if (!amStaff) {
        // Counts the change in one locked database step, so changes sent at the same time can't go past the limit.
        const { data: took } = await admin.rpc("rename_take", { uid: me.id, lim: RENAME_LIMIT });
        if (took === null || took === undefined) return reply({ error: `You've already changed your username ${RENAME_LIMIT} times.` }, 400);
      }
      const { error } = await admin.auth.admin.updateUserById(me.id, {
        email: `${nu}@${DOMAIN}`,
        email_confirm: true,
        user_metadata: { ...(me.user_metadata ?? {}), username: nu },
      });
      if (error) {
        if (!amStaff) await admin.rpc("rename_give_back", { uid: me.id });
        const taken = /already|registered|exists/i.test(error.message);
        console.error("rename", error.message);
        return reply({ error: taken ? TAKEN : "Could not change the username. Try again." }, 400);
      }
      await admin.from("recovery").update({ username: nu }).eq("user_id", me.id);
      if (rsv) await admin.from("reserved_names").delete().eq("username", nu);
      if (amStaff) await admin.from("reserved_names").upsert({ username: myName, note: "Old username", owner: me.id });
      return reply({ ok: true, username: nu, renamesLeft: await left() });
    }

    if (action === "feedback") {
      const kind = b.kind === "bug" ? "bug" : "idea";
      const msg = String(b.message ?? "").trim().slice(0, 1000);
      if (!msg) return reply({ error: "Write a message first." }, 400);
      const since = new Date(Date.now() - 3600e3).toISOString();
      const { count } = await admin.from("feedback").select("id", { count: "exact", head: true }).eq("user_id", me.id).gte("created_at", since);
      if ((count ?? 0) >= 5) return reply({ error: "You've sent a lot in the last hour. Please try again later." }, 429);
      const { error: fe } = await admin.from("feedback").insert({ user_id: me.id, username: myName, kind, message: msg });
      if (fe) { console.error(fe.message); return reply({ error: "Could not send. Try again." }, 500); }
      const label = kind === "bug" ? "Bug report" : "Feature idea";
      const title = `${label} from @${myName}`;
      const { data: admins } = await admin.from("app_admin").select("user_id");
      const ids = (admins ?? []).map((a) => a.user_id);
      if (ids.length) {
        const { data: sp } = await admin.from("members").select("space_id").in("user_id", ids).eq("role", "me");
        for (const s of sp ?? []) {
          const { error } = await admin.from("docs").insert({ space_id: s.space_id, path: "todo/" + rid(), data: { text: title.slice(0, 120), desc: msg.slice(0, 600), done: false, by: "app", at: Date.now(), comments: [] }, updated_at: new Date().toISOString() });
          if (error) console.error("todo", error.message);
        }
      }
      // @ts-ignore EdgeRuntime is provided by Supabase
      EdgeRuntime.waitUntil(sendOut(title, label, myName, msg));
      return reply({ ok: true });
    }

    // ----- saved usernames: anyone can keep up to 5 (the owner has no limit) -----
    if (action === "reserved" || action === "reserve" || action === "give-name") {
      if (action === "reserved") {
        const { data } = await admin.from("reserved_names").select("username,note,created_at").eq("owner", me.id).order("created_at", { ascending: false });
        let todoist = false;
        if (amAdmin) { const { data: tok } = await admin.from("app_secrets").select("key").eq("key", "todoist_token").maybeSingle(); todoist = !!tok; }
        return reply({ ok: true, names: data ?? [], todoist, limit: amStaff ? null : SAVE_LIMIT });
      }
      if (action === "give-name") {
        const nu = String(b.username ?? "").trim().toLowerCase();
        const to = String(b.to ?? "").trim().toLowerCase();
        if (!UN.test(nu) || !UN.test(to)) return reply({ error: "Usernames are 3 to 20 letters, numbers or _ (no spaces)." }, 400);
        const { data: mine } = await admin.from("reserved_names").select("username").eq("username", nu).eq("owner", me.id).maybeSingle();
        if (!mine) return reply({ error: "You don't have that username saved." }, 400);
        if (to === myName) return reply({ error: "That's your own username." }, 400);
        const friend = await findUser(to);
        if (!friend) return reply({ error: "No one has that username. Check the spelling." }, 400);
        const { count: fc } = await admin.from("reserved_names").select("username", { count: "exact", head: true }).eq("owner", friend.id);
        if ((fc ?? 0) >= SAVE_LIMIT && !(await isStaff(friend.id))) return reply({ error: "That person already has 5 saved usernames." }, 400);
        const { error: ge } = await admin.from("reserved_names").update({ owner: friend.id, note: "" }).eq("username", nu).eq("owner", me.id);
        if (ge) throw ge;
        return reply({ ok: true, to: unOf(friend) });
      }
      // reserve (or remove)
      const nu = String(b.username ?? "").trim().toLowerCase();
      if (!UN.test(nu)) return reply({ error: "Usernames are 3 to 20 letters, numbers or _ (no spaces)." }, 400);
      if (b.remove) { await admin.from("reserved_names").delete().eq("username", nu).eq("owner", me.id); return reply({ ok: true }); }
      if (nu === myName) return reply({ error: "That's your username already." }, 400);
      const { data: rsv } = await admin.from("reserved_names").select("owner").eq("username", nu).maybeSingle();
      if (rsv && rsv.owner !== me.id) return reply({ error: "Someone already saved that username." }, 400);
      if (!rsv && !amStaff) {
        const { count } = await admin.from("reserved_names").select("username", { count: "exact", head: true }).eq("owner", me.id);
        if ((count ?? 0) >= SAVE_LIMIT) return reply({ error: `You can save up to ${SAVE_LIMIT} usernames. Trade or remove one first.` }, 400);
      }
      if (await findUser(nu)) return reply({ error: "Someone already uses that username." }, 400);
      const { error } = await admin.from("reserved_names").upsert({ username: nu, note: String(b.note ?? "").slice(0, 60), owner: me.id });
      if (error) throw error;
      return reply({ ok: true });
    }

    // ----- owner-only actions -----
    if (!amAdmin) return reply({ error: "Only the site owner can do that." }, 403);

    if (action === "users") {
      const users: Record<string, unknown>[] = [];
      for (let page = 1; page < 50; page++) {
        const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
        if (error) throw error;
        users.push(...data.users.map((u) => ({ id: u.id, username: unOf(u), display: String(u.user_metadata?.display_name ?? ""), created_at: u.created_at, last: u.last_sign_in_at })));
        if (data.users.length < 1000) break;
      }
      const { data: mem } = await admin.from("members").select("user_id,space_id,role");
      const { data: stickerPerms } = await admin.from("sticker_permissions").select("user_id,allow_anywhere");
      const allowed = new Set((stickerPerms ?? []).filter((p) => p.allow_anywhere).map((p) => p.user_id));
      const bySpace: Record<string, string[]> = {};
      for (const m of mem ?? []) (bySpace[m.space_id] = bySpace[m.space_id] ?? []).push(m.role);
      const out = users.map((u) => {
        const m = (mem ?? []).find((x) => x.user_id === u.id);
        const roles = m ? bySpace[m.space_id] : [];
        return { id: u.id, username: u.username, display: u.display, created_at: u.created_at, last: u.last, role: m ? m.role : "", linked: m ? (m.role === "me" ? roles.includes("cg") : true) : false, you: u.id === me.id, stickerAnywhere: allowed.has(u.id) };
      }).sort((a, z) => String(z.created_at).localeCompare(String(a.created_at)));
      return reply({ ok: true, users: out });
    }

    if (action === "sticker-permission") {
      const target = String(b.user_id ?? "");
      const enabled = b.enabled === true;
      if (!/^[0-9a-f-]{36}$/i.test(target)) return reply({ error: "Choose a valid user." }, 400);
      const { data: targetUser, error: targetError } = await admin.auth.admin.getUserById(target);
      if (targetError || !targetUser?.user) return reply({ error: "That user could not be found." }, 404);
      const { error } = await admin.from("sticker_permissions").upsert({
        user_id: target, allow_anywhere: enabled, updated_by: me.id, updated_at: new Date().toISOString()
      }, { onConflict: "user_id" });
      if (error) throw error;
      return reply({ ok: true, user_id: target, enabled });
    }

    if (action === "switch") {
      const { data: mine } = await admin.from("members").select("space_id").eq("user_id", me.id).eq("role", "me").maybeSingle();
      if (!mine) return reply({ error: "No caregiver connected." }, 400);
      const { data: cgs } = await admin.from("members").select("user_id").eq("space_id", mine.space_id).eq("role", "cg");
      if (!cgs?.length) return reply({ error: "No caregiver connected." }, 400);
      const { data: cu, error: ce } = await admin.auth.admin.getUserById(cgs[0].user_id);
      if (ce || !cu?.user?.email) return reply({ error: "Could not find your caregiver's account." }, 400);
      const { data: link, error: le } = await admin.auth.admin.generateLink({ type: "magiclink", email: cu.user.email });
      if (le || !link?.properties?.hashed_token) { console.error("switch", le?.message); return reply({ error: "Could not open the account. Try again." }, 500); }
      return reply({ ok: true, token_hash: link.properties.hashed_token, username: unOf(cu.user) });
    }

    if (action === "todoist") {
      const token = String(b.token ?? "").trim();
      if (!token) { await admin.from("app_secrets").delete().eq("key", "todoist_token"); return reply({ ok: true, todoist: false }); }
      if (!/^[A-Za-z0-9]{20,100}$/.test(token)) return reply({ error: "That doesn't look like a Todoist token." }, 400);
      const r = await fetch("https://api.todoist.com/api/v1/projects?limit=1", { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) return reply({ error: "Todoist didn't accept that token. Copy it again and retry." }, 400);
      await admin.from("app_secrets").upsert({ key: "todoist_token", value: token });
      return reply({ ok: true, todoist: true });
    }

    return reply({ error: "Unknown action" }, 400);
  } catch (e) {
    console.error(action, String(e));
    return reply({ error: "Something went wrong. Try again." }, 500);
  }
});
