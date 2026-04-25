# Admin UI layout

Two pages, both served by `express.static` from `public/admin/`:

- **`index.html`** — the Ops Dashboard (Channels, Recordings, Mesh, Metrics)
- **`studio.html`** — the WHIP publisher (camera/screen → SFU)

## Module layout

```
admin/
├── shared/           reusable primitives, imported by both pages
│   ├── util.js         esc / arnEnc / shortArn / fmtBytes / copy
│   ├── storage.js      theme / bearer token / per-channel stream keys / recent-arn history
│   ├── ui.js           wireThemeToggle · notify · setLoading · showError · confirmAction
│   └── api.js          api() · streamKeyApi() · ApiError
├── studio/           studio.html entry + per-concern modules
│   ├── state.js        shared mutable `state` object + selectedSourceKind()
│   ├── media.js        captureMedia() (camera / screen / mic blend)
│   ├── badges.js       setBadge · setChips · setIceUi · setConnUi · updateRecChip
│   ├── stats.js        startStatsPolling / pollStats — bitrate + net-quality overlay
│   ├── peer.js         fetchIceConfig · waitForIceGather · attachPeerConnectionUi · startMediaWatchdog
│   ├── channels.js     searchable combobox (loadChannels / selectChannel / wireCombobox)
│   ├── lifecycle.js    captureAndStart / start / stop / togglePause / swapSource
│   └── main.js         entrypoint — wires DOM listeners, kicks off loadChannels()
└── dashboard/        index.html entry (single-file; split later if useful)
    └── main.js         everything: tabs, channels CRUD, recordings tab, mesh panel
```

## Conventions

- ES modules, no bundler. Browsers load `<script type="module" src="./studio/main.js">`
  and resolve relative imports natively.
- `state` is a plain mutable object exported once and imported everywhere —
  no reactivity layer. Treat writes as authoritative; UI re-renders are
  triggered explicitly by the mutator.
- DOM IDs live in `*.html`; modules `getElementById()` directly. No abstraction.
- Shared `ui.js` primitives assume the target IDs (`toast-container`,
  `errors`, `err-msg`, `err-actions`, `confirm-*`, `theme-toggle`) are
  present on the page — both `index.html` and `studio.html` include them.

## Adding a new admin page

1. Add the markup to a new `*.html` file.
2. Include the shared fixtures (`<div id="toast-container">`, the confirm
   modal, the errors banner, the theme toggle button).
3. Create a `newpage/` directory with a `main.js` that imports from
   `../shared/` and wires its own listeners.
4. Reference it: `<script type="module" src="./newpage/main.js">`.
