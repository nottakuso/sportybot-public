# SportyBot Desktop

SportyBot runs each customer’s sportsbook browser sessions on their own Mac or Windows computer. The Electron shell starts a loopback-only Node engine, serves the React dashboard, and keeps persistent Chrome profiles in the operating system’s app-data directory. A small HTTPS control plane handles Firebase identity and plan access; it never hosts customer sportsbook browsers or credentials.

## Repository boundary

This directory is ready to become the public repository. The root `.gitignore` excludes all environment files, browser profiles, generated installers, and the private admin/control-plane source:

- `private/`
- `backend/admin/`
- `backend/plans/store.js`
- `frontend/src/admin/`
- every `.env` file except safe `.env.example` templates

Before the first public push, run `git status --ignored` and confirm those paths remain ignored. Never force-add them.

## Local development

Use Node 24 or newer.

```bash
cd backend && npm ci
cd ../frontend && npm ci && npm run build
cd ../desktop && npm ci
cp app-config.example.json app-config.json
npm start
```

Fill `desktop/app-config.json` with the public Render URL and Firebase web configuration. Firebase web keys identify the project and are intentionally client-visible; service-account credentials and the desktop session secret belong only in the private control-plane environment.

The resource preparation step uses an allowlist. It packages the built frontend, public backend modules, production dependencies, and Puppeteer’s downloaded Chrome. It does not copy `.env`, profiles, the admin UI, or private plan storage.

## Render control plane

Render is a good fit for the stateless HTTPS control plane. Deploy `private/control-plane` from a separate private repository, configure its `.env.example` values, and store the Firebase service-account JSON only in Render’s secret environment. Firestore is the authoritative plan store, so the service does not depend on Render’s ephemeral filesystem.

Do not run customer Chrome sessions on Render. They need durable local profiles, considerable memory, low input latency, and one browser context per customer.

## Installers and GitHub Releases

The release workflow verifies backend tests plus frontend lint/build, then creates a signed/notarized macOS app ZIP and a Windows Squirrel installer/ZIP. Add these GitHub repository variables before running it:

- `CONTROL_PLANE_URL`
- `FIREBASE_PROJECT_ID`
- `FIREBASE_API_KEY`
- `FIREBASE_AUTH_DOMAIN`
- `FIREBASE_APP_ID`

Unsigned builds are suitable only for internal testing. For normal installs, add the macOS certificate/notarization secrets and Windows PFX secrets referenced in `.github/workflows/release.yml`. Tag a release such as `v1.0.0`; GitHub Actions publishes the generated artifacts to that tag.

## Security model

The engine binds to `127.0.0.1` on an operating-system-selected port. Electron creates a fresh 256-bit capability for every launch; all API calls and the WebSocket must present it. Firebase tokens are verified by the private control plane, and the local engine holds only a short-lived control-plane session. Sportsbook profiles remain local and are never included in a build.

Users remain responsible for complying with sportsbook terms and applicable laws in their jurisdiction.
