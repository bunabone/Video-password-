# AGENTS.md — guide for AI coding agents

This file is for any AI agent (or developer) that reads or changes this project.
The product spec, in Hebrew, is in [docs/SPEC.md](docs/SPEC.md). Read it before changing behaviour.

## What this is

A private screening site for **Frames Productions**, a documentary production
company. The owner sends each viewer a personal code; the viewer types it and
watches the film in the browser. The owner is **not a programmer** and speaks
Hebrew: every user-facing text is Hebrew, right-to-left (`dir="rtl"`), and
instructions to the owner must say exactly what to click.

Live site: https://frames-productions.pages.dev (admin: `/admin`).
Everything runs on Cloudflare's free tier — keep it that way (no paid services).

## Architecture

- **Cloudflare Worker `video-vault`** (`src/worker.js`) — the whole server: pages, API, video delivery.
  - The pages in `public/` are bundled into the Worker by `scripts/build-assets.mjs`,
    which writes `src/assets.generated.js` (git-ignored, generated on every dev/deploy).
    HTML references to `/file` get `?v=<content-hash>` automatically (cache busting).
  - Images are stored as base64 and decoded by the Worker; text files as strings.
- **Cloudflare Pages project `frames-productions`** (`pages/`) — only a branded address.
  `pages/dist/_worker.js` forwards every request to the Worker via a service binding.
  It never needs redeploying when the Worker changes.
- **Storage**
  - R2 bucket `video-vault` (binding `VIDEOS`): one folder per film —
    `<video>/index.m3u8`, `<video>/enc.key`, `<video>/segNNN.ts`, optional `poster.jpg`, `poster-og.jpg`.
  - KV `CODES`:
    - `code:<CODE>` — a viewer code: name, video, expires, maxDevices, devices…
    - `vinfo:<video>` — film details: title, label (admin-only), description, duration, poster version, pub id.
    - `pub:<id>` → video — public invitation page id (`/f/<id>`).
    - `settings` — Cloudflare usage token, Resend mail key, notify address and switches.
      Never log, print or return these values.
  - D1 `DB`: tables `views` (one row per viewing session) and `coverage`
    (per code+video bitmap of 10-second pieces actually played; drives the
    "watched %" column and the start/finish emails). Schema is created in code (`getDb`).
- **Video**: HLS encrypted with AES-128. The key is served only to a logged-in viewer.
  hls.js (in `public/vendor/`) on most browsers, native HLS on iOS.

## Main files

| File | What |
|---|---|
| `src/worker.js` | Router, viewer login + device lock, video/key serving, view logging, admin API, emails, film page |
| `src/usage.js` | Free-tier usage tab (Cloudflare GraphQL) |
| `public/index.html` | Code entry page |
| `public/film.html` | Invitation page template `/f/<id>` (poster, details, empty code box, WhatsApp preview tags) |
| `public/watch.html`, `watch.js` | Player, watermark, viewing log |
| `public/admin.html`, `admin.js` | Admin panel (codes, views, films, mail alerts, usage). Installable app (`admin.webmanifest`, `admin-sw.js`) |
| `public/style.css` | All styles (dark theme, phone layout at ≤700px turns tables into cards) |
| `scripts/Upload-Video.bat` | Windows uploader window (batch + PowerShell 5.1 polyglot, WinForms, ffmpeg) |
| `scripts/prepare-video.*` | Manual HLS preparation |

Routes: viewer `POST /api/login`, `GET /api/me`, `POST /api/logout`,
`POST /api/view/start`, `POST /api/view/ping`, `GET /v/<video>/<file>`, `GET /f/<id>`;
admin `/api/admin/*` (login, codes, videos, views, coverage, settings, usage, upload, tool).

## Develop and test

```bash
npm install
printf 'ADMIN_PASSWORD=test-admin-pw\nSESSION_SECRET=dev-secret-change-me-0123456789\n' > .dev.vars
npx wrangler dev --port 8787 --ip 127.0.0.1     # http://127.0.0.1:8787  (admin: /admin)
```

- There is no unit-test suite. Verify changes in a real browser (Playwright works),
  at **desktop and phone size** (e.g. iPhone 13), and check the browser console for errors.
- `node --check` every JS file you change.
- Local dev uses local copies of R2/KV/D1, never production data.
- Emails: set `MAIL_API_URL` in `.dev.vars` to a mock endpoint to test without sending real mail.

## How changes reach the live site

- Work on your own branch and open a **pull request** to the default branch.
  The `Check` workflow builds the site and syntax-checks all JS on every pull request.
- When a change is merged (pushed) to the default branch, the `Deploy` workflow
  (`.github/workflows/deploy.yml`) publishes it to Cloudflare automatically, using the
  repository secret `CLOUDFLARE_API_TOKEN`. Agents do not need Cloudflare access.
- Manual deploy (only with your own token): `npx wrangler deploy`.

Secrets live in Cloudflare (`npx wrangler secret put ADMIN_PASSWORD` / `SESSION_SECRET`),
never in the repository. Do not commit `.dev.vars`, keys, tokens or the owner's email.

## Rules

1. **Do not break what viewers already have**: existing codes, links (`/f/<id>`), sessions and the viewing log must keep working after a change.
2. Keep the UI in **Hebrew, RTL**, consistent with the existing dark design and the Frames logo colours.
3. The code box on the invitation page stays **empty** — viewers must type their code.
4. Viewing progress counts only **continuous real playback** (see `watch.js`, "viewing log"); scrubbing must not count.
5. The watermark is tiny, bottom-left. iPhone full screen uses the native player (watermark not visible there) — known trade-off.
6. KV is eventually consistent (changes may take up to ~60 s to appear everywhere).
7. `scripts/Upload-Video.bat` must run on stock Windows PowerShell 5.1: keep it UTF-8, avoid PS 7-only syntax,
   and avoid integer literals ≥ 0x80000000 (they become negative in PS 5.1).
8. Free tier only; no new paid services without the owner's explicit approval.
9. Explain every change to the owner in simple Hebrew, with exact steps if they need to do something.
10. Alert emails (Resend, sender `onboarding@resend.dev`) must contain **no links**: with a link to the
    `*.pages.dev` site they were filtered and never reached the owner; without links they arrive.
11. The start email is sent once per code (its first real view). Deleting all views of a code, or the code,
    resets that, so the owner can delete their own test views.
