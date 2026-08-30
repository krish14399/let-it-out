# Let It Out

A private, paper-feeling space to write what you're carrying and then keep it in
the Bag (crumpled), release it as a Bird, or preserve it as a Star in the Jar.

Built with **React + Vite**. No backend required — it runs fully in the browser
and saves memories in `localStorage`. Google sign-in + cross-device sync are an
optional add-on (Supabase) that you can turn on later.

## Run locally

Requires Node 18+.

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # production build into ./dist
npm run preview    # preview the built app
```

## Deploy to Vercel

1. Push this folder to a GitHub repo.
2. In Vercel: **New Project → Import** the repo.
3. Vercel auto-detects Vite. Confirm:
   - **Framework preset:** Vite
   - **Build command:** `npm run build`
   - **Output directory:** `dist`
4. Deploy. That's it — it works immediately in guest mode.

(Or use the CLI: `npm i -g vercel && vercel`.)

### Other hosts
Any static host works, since the build is plain static files in `dist/`:
- **Netlify:** build `npm run build`, publish directory `dist`.
- **Cloudflare Pages / GitHub Pages / S3:** upload `dist/`.

## Optional: real Google sign-in (Supabase)

The app runs in guest mode until you provide Supabase env vars. To enable
Google sign-in and cloud sync:

1. Create a project at supabase.com.
2. **Authentication → Providers → Google:** enable it and add your Google OAuth
   client ID/secret; set your site + redirect URLs (your Vercel domain).
3. Create the memories table and row-level security:

   ```sql
   create table public.memories (
     id text primary key,
     user_id uuid not null references auth.users (id) on delete cascade,
     content text,
     state text,
     archived boolean default false,
     created_at timestamptz,
     updated_at timestamptz
   );
   alter table public.memories enable row level security;
   create policy "own rows" on public.memories
     for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
   ```

4. Add env vars (locally in `.env`, and in Vercel → Project → Settings →
   Environment Variables):

   ```
   VITE_SUPABASE_URL=https://YOUR-PROJECT.supabase.co
   VITE_SUPABASE_ANON_KEY=your-public-anon-key
   ```

Redeploy. With the vars set, "Continue with Google" performs real OAuth and
memories sync to the account; without them, everything stays local.

## Project layout

```
index.html            app entry
vite.config.js        Vite + React plugin
.env.example          copy to .env to enable Supabase (optional)
src/
  main.jsx            mounts <App/>
  CarryApp.jsx        the whole app (UI, storage, auth, export)
  supabaseClient.js   reads env vars; null in guest mode
  index.css           minimal global styles
```

## Notes
- Guest data lives in `localStorage` under `letitout:*` keys.
- Assets (logo, sounds) are generated/inlined, so there are no external files.
- Sounds use Tone.js; PDF export is generated in-browser with no libraries.
