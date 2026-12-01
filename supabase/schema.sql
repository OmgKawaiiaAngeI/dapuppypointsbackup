-- Puppy Points: full database setup (tables, privacy rules and functions). No user data.
-- Run once on a new, empty Supabase project.

-- ---------- spaces, members, invites, docs ----------
create table public.spaces (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
create table public.members (
  space_id uuid not null references public.spaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('me','cg')),
  joined_at timestamptz not null default now(),
  primary key (space_id, user_id)
);
create index members_user_idx on public.members(user_id);
create table public.invites (
  code text primary key,
  space_id uuid not null references public.spaces(id) on delete cascade,
  created_at timestamptz not null default now(),
  used_by uuid references auth.users(id) on delete set null
);
create table public.docs (
  space_id uuid not null references public.spaces(id) on delete cascade,
  path text not null check (char_length(path) < 200),
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (space_id, path)
);

alter table public.spaces enable row level security;
alter table public.members enable row level security;
alter table public.invites enable row level security;
alter table public.docs enable row level security;

create or replace function public.is_member(sid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.members m where m.space_id = sid and m.user_id = (select auth.uid()));
$$;
create or replace function public.is_member_text(sid text)
returns boolean language plpgsql stable security definer set search_path = public as $$
begin
  if sid is null or sid !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return false; end if;
  return public.is_member(sid::uuid);
end $$;

create policy "members read spaces" on public.spaces for select to authenticated using (public.is_member(id));
create policy "members read members" on public.members for select to authenticated using (public.is_member(space_id));
create policy "members read docs" on public.docs for select to authenticated using (public.is_member(space_id));
create policy "members insert docs" on public.docs for insert to authenticated with check (public.is_member(space_id));
create policy "members update docs" on public.docs for update to authenticated using (public.is_member(space_id)) with check (public.is_member(space_id));
create policy "members delete docs" on public.docs for delete to authenticated using (public.is_member(space_id));

create or replace function public.create_space()
returns uuid language plpgsql security definer set search_path = public as $$
declare sid uuid; uid uuid := auth.uid();
begin
  if uid is null then raise exception 'not signed in'; end if;
  select space_id into sid from public.members where user_id = uid limit 1;
  if sid is not null then return sid; end if;
  insert into public.spaces(owner) values (uid) returning id into sid;
  insert into public.members(space_id, user_id, role) values (sid, uid, 'me');
  return sid;
end $$;

create or replace function public.create_invite()
returns text language plpgsql security definer set search_path = public as $$
declare sid uuid; c text := ''; uid uuid := auth.uid(); alphabet text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; i int;
begin
  select space_id into sid from public.members where user_id = uid and role = 'me' limit 1;
  if sid is null then raise exception 'only the owner can invite'; end if;
  delete from public.invites where space_id = sid and used_by is null;
  for i in 1..6 loop c := c || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1); end loop;
  insert into public.invites(code, space_id) values (c, sid);
  return c;
end $$;

create or replace function public.join_space(invite_code text)
returns uuid language plpgsql security definer set search_path = public as $$
declare inv public.invites; uid uuid := auth.uid();
begin
  if uid is null then raise exception 'not signed in'; end if;
  select * into inv from public.invites where code = upper(trim(invite_code)) and used_by is null and created_at > now() - interval '7 days';
  if inv.code is null then raise exception 'invalid or expired code'; end if;
  if exists(select 1 from public.members where user_id = uid) then raise exception 'this account already has a site'; end if;
  insert into public.members(space_id, user_id, role) values (inv.space_id, uid, 'cg');
  update public.invites set used_by = uid where code = inv.code;
  return inv.space_id;
end $$;

create or replace function public.remove_caregivers()
returns void language plpgsql security definer set search_path = public as $$
declare sid uuid;
begin
  select space_id into sid from public.members where user_id = auth.uid() and role = 'me' limit 1;
  if sid is null then raise exception 'only the owner can do this'; end if;
  delete from public.members where space_id = sid and role = 'cg';
end $$;

revoke execute on function public.create_space(), public.create_invite(), public.join_space(text), public.remove_caregivers() from public, anon;
grant execute on function public.create_space(), public.create_invite(), public.join_space(text), public.remove_caregivers() to authenticated;
revoke execute on function public.is_member(uuid), public.is_member_text(text) from public, anon;
grant execute on function public.is_member(uuid), public.is_member_text(text) to authenticated;

alter table public.docs replica identity full;
alter publication supabase_realtime add table public.docs;

-- ---------- photo storage ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('wish', 'wish', false, 10485760, array['image/jpeg','image/png','image/webp','image/gif','image/heic','image/heif']);
create policy "members read wish photos" on storage.objects for select to authenticated using (bucket_id = 'wish' and public.is_member_text((storage.foldername(name))[1]));
create policy "members add wish photos" on storage.objects for insert to authenticated with check (bucket_id = 'wish' and public.is_member_text((storage.foldername(name))[1]));
create policy "members delete wish photos" on storage.objects for delete to authenticated using (bucket_id = 'wish' and public.is_member_text((storage.foldername(name))[1]));

-- ---------- recovery codes (server only) ----------
create table public.recovery (
  user_id uuid primary key references auth.users(id) on delete cascade,
  username text unique not null,
  hash text not null,
  fails int not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.recovery enable row level security;
revoke all on public.recovery from anon, authenticated;

create or replace function public.recovery_try(p_username text)
returns table(r_user_id uuid, r_hash text, r_allowed boolean)
language plpgsql security definer set search_path = public as $$
declare rec public.recovery%rowtype;
begin
  select * into rec from public.recovery where username = p_username for update;
  if not found then return; end if;
  if rec.locked_until is not null and rec.locked_until > now() then
    return query select rec.user_id, rec.hash, false; return;
  end if;
  if rec.fails + 1 > 5 then
    update public.recovery set fails = 0, locked_until = now() + interval '15 minutes' where user_id = rec.user_id;
    return query select rec.user_id, rec.hash, false; return;
  end if;
  update public.recovery set fails = rec.fails + 1, locked_until = null where user_id = rec.user_id;
  return query select rec.user_id, rec.hash, true;
end $$;
revoke all on function public.recovery_try(text) from public, anon, authenticated;
grant execute on function public.recovery_try(text) to service_role;

-- ---------- owner, updates, feedback, secrets ----------
create table public.app_admin (user_id uuid primary key references auth.users(id) on delete cascade);
alter table public.app_admin enable row level security;
revoke all on public.app_admin from anon, authenticated;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.app_admin where user_id = (select auth.uid()));
$$;
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

create table public.reserved_names (
  username text primary key check (username ~ '^[a-z0-9_]{3,20}$'),
  note text not null default '',
  created_at timestamptz not null default now(),
  owner uuid references auth.users(id) on delete cascade
);
alter table public.reserved_names enable row level security;
create policy reserved_admin_all on public.reserved_names for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));

create table public.news (
  id bigint generated always as identity primary key,
  title text not null check (char_length(title) between 1 and 80),
  body text not null default '' check (char_length(body) <= 2000),
  created_at timestamptz not null default now()
);
alter table public.news enable row level security;
create policy news_read on public.news for select to authenticated using (true);
create policy news_admin_ins on public.news for insert to authenticated with check ((select public.is_admin()));
create policy news_admin_upd on public.news for update to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy news_admin_del on public.news for delete to authenticated using ((select public.is_admin()));

create table public.feedback (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users(id) on delete set null,
  username text not null default '',
  kind text not null check (kind in ('idea','bug')),
  message text not null check (char_length(message) between 1 and 1000),
  created_at timestamptz not null default now()
);
alter table public.feedback enable row level security;
create policy feedback_admin_read on public.feedback for select to authenticated using ((select public.is_admin()));
create index feedback_user_time on public.feedback(user_id, created_at);

create table public.app_secrets (key text primary key, value text not null);
alter table public.app_secrets enable row level security;
revoke all on public.app_secrets from anon, authenticated;

insert into public.news(title, body) values
('Add the site to your home screen', 'You can keep this site on your home screen so it opens like an app, full screen, with its own icon.

iPhone (Safari): tap the Share button (the square with an arrow). If you only see three dots, tap them first, then Share. Scroll down and tap Add to Home Screen. Leave "Open as Web App" on, then tap Add.

Android (Chrome): tap the three dots at the top right, then tap Add to Home screen or Install app, then tap Install.

After that, open it from the new icon on your home screen. You stay signed in.');

-- staff = the owner and the caregivers in the owner's own space
create or replace function public.is_staff(uid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.app_admin a where a.user_id = uid)
      or exists(select 1 from public.members m join public.members o on o.space_id = m.space_id
                join public.app_admin a on a.user_id = o.user_id
                where m.user_id = uid and m.role = 'cg' and o.role = 'me');
$$;
revoke all on function public.is_staff(uuid) from public, anon, authenticated;
grant execute on function public.is_staff(uuid) to service_role;

-- ---------- username change limit ----------
create table public.rename_counts (user_id uuid primary key references auth.users(id) on delete cascade, n int not null default 0);
alter table public.rename_counts enable row level security;
revoke all on public.rename_counts from anon, authenticated;
create or replace function public.rename_take(uid uuid, lim int) returns int
language plpgsql security definer set search_path = public as $$
declare v int;
begin
  insert into public.rename_counts(user_id, n) values (uid, 0) on conflict (user_id) do nothing;
  update public.rename_counts set n = n + 1 where user_id = uid and n < lim returning n into v;
  return v;
end $$;
create or replace function public.rename_give_back(uid uuid) returns void
language sql security definer set search_path = public as $$
  update public.rename_counts set n = greatest(0, n - 1) where user_id = uid;
$$;
create or replace function public.rename_used(uid uuid) returns int
language sql stable security definer set search_path = public as $$
  select coalesce((select n from public.rename_counts where user_id = uid), 0);
$$;
revoke all on function public.rename_take(uuid,int), public.rename_give_back(uuid), public.rename_used(uuid) from public, anon, authenticated;
grant execute on function public.rename_take(uuid,int), public.rename_give_back(uuid), public.rename_used(uuid) to service_role;

-- ---------- ideas from others ----------
create table public.app_settings (key text primary key, value text not null);
alter table public.app_settings enable row level security;
create policy settings_read on public.app_settings for select to authenticated using (true);
create policy settings_admin on public.app_settings for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
insert into public.app_settings(key,value) values ('inspo_prompt','Do you want to see and share task, reward and punishment ideas with other people who use this site? Only the ideas you choose to post are shared, under a name you pick. Your own account stays private.');

create table public.inspo_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  alias text check (alias is null or char_length(alias) between 1 and 20),
  joined_at timestamptz not null default now()
);
alter table public.inspo_members enable row level security;
create policy inspo_members_own on public.inspo_members for select to authenticated using (user_id = (select auth.uid()));

create table public.inspo_posts (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users(id) on delete cascade,
  alias text not null,
  kind text not null check (kind in ('task','reward','punish')),
  name text not null check (char_length(name) between 1 and 60),
  pts int not null default 0 check (pts between 0 and 100000),
  ptype text not null default '' check (ptype in ('','daily','extra','points','chore')),
  descr text not null default '' check (char_length(descr) <= 300),
  created_at timestamptz not null default now()
);
create index inspo_posts_kind_time on public.inspo_posts(kind, created_at desc);
alter table public.inspo_posts enable row level security;
create or replace function public.inspo_joined() returns boolean language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.inspo_members where user_id = (select auth.uid()));
$$;
revoke all on function public.inspo_joined() from public, anon;
grant execute on function public.inspo_joined() to authenticated;
create policy inspo_read on public.inspo_posts for select to authenticated using ((select public.inspo_joined()) or (select public.is_admin()));

create or replace function public.inspo_join() returns void language sql security definer set search_path = public as $$
  insert into public.inspo_members(user_id) values ((select auth.uid())) on conflict do nothing;
$$;
create or replace function public.inspo_set_alias(a text) returns text language plpgsql security definer set search_path = public as $$
declare cur text; v text := btrim(coalesce(a,''));
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if v = '' then v := 'user'; end if;
  if char_length(v) > 20 or v !~ '^[A-Za-z0-9_ .-]+$' then raise exception 'bad alias'; end if;
  insert into public.inspo_members(user_id) values (auth.uid()) on conflict do nothing;
  select alias into cur from public.inspo_members where user_id = auth.uid() for update;
  if cur is not null then return cur; end if;
  update public.inspo_members set alias = v where user_id = auth.uid();
  return v;
end $$;
create or replace function public.inspo_post(p_kind text, p_name text, p_pts int, p_ptype text, p_descr text) returns bigint language plpgsql security definer set search_path = public as $$
declare al text; n int; nid bigint;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select alias into al from public.inspo_members where user_id = auth.uid();
  if al is null then raise exception 'no alias'; end if;
  select count(*) into n from public.inspo_posts where user_id = auth.uid() and created_at > now() - interval '1 day';
  if n >= 20 then raise exception 'too many posts today'; end if;
  insert into public.inspo_posts(user_id, alias, kind, name, pts, ptype, descr)
    values (auth.uid(), al, p_kind, btrim(p_name), greatest(0, coalesce(p_pts,0)), coalesce(p_ptype,''), btrim(coalesce(p_descr,'')))
    returning id into nid;
  return nid;
end $$;
revoke all on function public.inspo_join(), public.inspo_set_alias(text), public.inspo_post(text,text,int,text,text) from public, anon;
grant execute on function public.inspo_join(), public.inspo_set_alias(text), public.inspo_post(text,text,int,text,text) to authenticated;

-- people only see post ids and names, never who posted
revoke select on public.inspo_posts from anon, authenticated;
grant select (id, alias, kind, name, pts, ptype, descr, created_at) on public.inspo_posts to authenticated;
revoke insert, update, delete on public.inspo_posts from anon, authenticated;
create or replace function public.inspo_mine() returns setof bigint language sql stable security definer set search_path = public as $$
  select id from public.inspo_posts where user_id = (select auth.uid());
$$;
revoke all on function public.inspo_mine() from public, anon;
grant execute on function public.inspo_mine() to authenticated;
create or replace function public.inspo_me() returns table(joined boolean, alias text) language sql stable security definer set search_path = public as $$
  select true, m.alias from public.inspo_members m where m.user_id = (select auth.uid());
$$;
revoke all on function public.inspo_me() from public, anon;
grant execute on function public.inspo_me() to authenticated;
create or replace function public.inspo_delete(pid bigint) returns boolean language plpgsql security definer set search_path = public as $$
declare n int;
begin
  delete from public.inspo_posts where id = pid and (user_id = auth.uid() or exists(select 1 from public.app_admin where user_id = auth.uid()));
  get diagnostics n = row_count;
  return n > 0;
end $$;
revoke all on function public.inspo_delete(bigint) from public, anon;
grant execute on function public.inspo_delete(bigint) to authenticated;

-- ---------- make the first person who signs up the owner ----------
-- After you create your own account on the site, run this once with your username:
-- insert into public.app_admin(user_id) select id from auth.users where email = 'YOURNAME@users.selfcare.invalid';

-- Shared emoji parts (image only, checked by an owner before they show)
create table if not exists public.inspo_emoji (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  alias text not null,
  part text not null check (part in ('base','eyes','mouth','acc')),
  img text not null check (img ~ '^data:image/(png|jpeg);base64,[A-Za-z0-9+/=]+$' and length(img) <= 70000),
  status text not null default 'pending' check (status in ('pending','approved')),
  created_at timestamptz not null default now()
);
alter table public.inspo_emoji enable row level security;
revoke all on public.inspo_emoji from anon, authenticated;
-- functions: inspo_emoji_post(part,img), inspo_emoji_list(), inspo_emoji_review(id,ok), inspo_emoji_delete(id)
-- (security definer; see the inspo_emoji migration applied to the project)

-- Princess-only switch for the Emojis side of the Ideas page (app_settings key 'emoji_side', default off)
-- function: set_emoji_side(on_ boolean), see the emoji_side_toggle migration applied to the project
