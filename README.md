# Calenvyx

All your Google calendars in one view: a native macOS calendar app built with **Tauri 2** (Rust) and React.

You can connect several Google accounts (work, personal, side projects). Their calendars are merged into one
color-coded Day / Week / Month / Year view, and you can create and edit events in any of them.

- **Sign-in:** Google OAuth 2.0 for installed apps, in your default browser. It uses a loopback redirect, PKCE and a `state` check. Calenvyx never sees your password.
- **Tokens:** refresh tokens are stored in the **macOS Keychain**. Access tokens are kept in memory only.
- **Cache:** events are stored in a local SQLite database, so the views load instantly and work offline. A background sync keeps them up to date.
- **Reminders:** each event's Google reminders show up as macOS notifications, for calendars with notifications turned on.

## 1. Requirements

- macOS 14+, Xcode Command Line Tools
- Rust (stable) — `rustup`
- Node 20+ and pnpm

```bash
pnpm install
```

## 2. Create a Google OAuth client (one time)

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a project (or pick an existing one).
2. Go to **APIs & Services → Library**, find **Google Calendar API** and enable it.
3. Go to **APIs & Services → OAuth consent screen**:
   - User type: **External** (or Internal for a Workspace-only app).
   - Add the scopes `openid`, `email`, `profile` and `https://www.googleapis.com/auth/calendar`.
   - While the app is in **Testing**, add every Google account you want to connect under **Test users**.
4. Go to **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Desktop app**.
   - Leave the redirect URIs alone. Desktop clients accept `http://127.0.0.1:<any port>`, which Calenvyx picks at runtime.
5. Copy the client ID and client secret into `.env` in the project root:

```bash
cp .env.example .env
# then edit .env:
GOOGLE_CLIENT_ID=1234567890-xxxx.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-xxxxxxxx
```

Google treats a Desktop-app client secret as not confidential, because it is embedded in installed apps. `.env` is still git-ignored.

## 3. Run

```bash
pnpm tauri dev        # development (hot reload)
pnpm tauri build      # release .app + .dmg in src-tauri/target/release/bundle/
```

Without a `.env`, the welcome screen tells you sign-in isn't configured and offers **Explore with demo data**.
You can also run only the frontend, with demo data, in a browser: `pnpm dev` → http://localhost:1420

## Project layout

```
src-tauri/            Rust backend (Tauri 2)
  src/oauth.rs        OAuth: loopback + PKCE flow, token exchange, refresh, revoke
  src/tokens.rs       per-account access-token cache with single-flight refresh
  src/keychain.rs     refresh tokens in the macOS Keychain
  src/google.rs       Google Calendar API v3 client
  src/sync.rs         background + incremental sync into SQLite
  src/db.rs           SQLite cache (accounts, calendars, events, settings)
  src/reminders.rs    macOS notifications for event reminders
  src/commands.rs     the frontend API (Tauri commands)
src/                  React frontend
  lib/api.ts          backend facade (Tauri, or the mock backend for demo mode)
  store/app.ts        app state (zustand)
  features/           shell, sidebar, toolbar, timegrid (week/day), month, year, inspector, composer,
                      welcome, connect, settings
Screens/, Styles/     Brilliant design canvases
Exports/screens/      exported design PNGs + DESIGN_SPEC.md
```

## Privacy

- Calenvyx talks only to Google's own endpoints. There is no Calenvyx server.
- Removing an account in Settings deletes its local cache and Keychain item and revokes the token. Nothing is deleted from Google.
