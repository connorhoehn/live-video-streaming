# Admin UI (React / Vite / TypeScript)

The SPA that replaces the inline-JS vanilla pages under `public/admin/*.html`.
Routes:

- `/dashboard` — channels, cluster endpoints
- `/studio`    — WHIP publisher for real operators (camera / screen)
- `/test`      — minimal test client for stress-testing (canvas source / loop file)

## Why this exists

The vanilla `public/admin/*` pages are the reference implementation today.
Every round of WebRTC debugging ended up patching inline script tags under
Node's `express.static`; HMR-less, hand-written, `kubectl cp`'d to pods. This
SPA replaces that loop.

## Dev

```bash
cd ui
pnpm install    # or npm install
pnpm run dev    # → http://localhost:5173 (proxies /api to localhost:3901)
```

The dev server proxies `/api/*` to the Tilt-managed `pod/sfu-0` on port 3901.
Run `tilt up --port=10380` first.

## Build

```bash
pnpm run build   # → dist/
```

The build output ships with the SFU Docker image under `/app/public/ui/`.
Static mount in Express: `app.use('/ui', express.static('public/ui'))`.

## Architecture

```
src/
├── main.tsx          # entrypoint: React root + BrowserRouter
├── App.tsx           # top nav + <Routes>
├── routes/
│   ├── Dashboard.tsx
│   ├── Studio.tsx
│   └── TestClient.tsx
├── lib/
│   ├── api.ts        # typed fetch wrapper → /api/*
│   ├── publisher.ts  # WHIP publisher (reusable by Studio + TestClient)
│   └── sources.ts    # synthetic MediaStream sources (canvas, loop file)
└── styles.css        # minimal dark theme
```

Shared primitives are inlined here (not imported from `public/admin/shared/`);
once this SPA is the canonical UI we delete the vanilla pages and move things
here permanently.
