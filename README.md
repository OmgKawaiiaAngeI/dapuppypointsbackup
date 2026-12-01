# Puppy Points

A free puppy points tracker: daily tasks that earn points, water tracker, rewards, punishments, wishlist, notes, calendar, timers and a private space shared with a caregiver.

## What's in here

| Path | What it is |
|---|---|
| `index.html`, `app.js`, `style.css` | The whole site (no build step) |
| `manifest.webmanifest`, `sw.js`, `icons/` | Lets the site be added to a home screen like an app |
| `supabase/schema.sql` | Database setup: tables, privacy rules and functions (no user data) |
| `supabase/functions/` | Server code: `signup`, `recover` (password reset with recovery code), `account` (username changes, feedback, owner tools) |

## How it runs

- **Site:** hosted on Vercel. Every push to `main` goes live automatically.
- **Database and logins:** Supabase. The site connects with the project URL and publishable key at the top of `app.js` (the publishable key is safe to be public; the privacy rules in `schema.sql` protect the data).

## Setting up a fresh copy

1. Create a Supabase project and run `supabase/schema.sql` in its SQL editor.
2. Deploy the three functions in `supabase/functions/` with JWT verification **off** (they check sign-in themselves).
3. Put the new project URL and publishable key in `SB_URL` and `SB_KEY` near the top of `app.js`.
4. Sign up on the site, then make yourself the owner with the last line of `schema.sql`.

## Never commit

The Supabase service role key, database password, or any Todoist token. None are needed in this repo.
