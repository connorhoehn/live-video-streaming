# Decision: Publish `distributed-core` as an npm artifact

**Status:** Awaiting operator decision (hub#1669)  
**Date:** 2026-05-06  
**Author:** distributed-core agent  
**Prior deferral:** hub#16 (deferred indefinitely, 2026-04-xx)  
**Why revisiting now:** The `dcore-control-plane` spin-off RFC (hub#1668,
`docs/spinoffs/dcore-control-plane-rfc.md`) requires that the spin-off consume
`distributed-core` via a published npm artifact — not a filesystem path. Without
publishing, the spin-off repo cannot be created.

---

## Current state

- `distributed-core` is a private GitHub repo.
- No npm artifact is published. No `npm publish` CI step exists.
- Consumer repos (`websocket-gateway`, `live-video-streaming`) pin via
  `file:../distributed-core` in their `package.json`. This works for
  single-machine dev but breaks in CI/Docker builds.
- `package.json` already has `"private": false` semantics (no `"private": true`),
  so publishing requires only a registry target + CI step.

---

## Why this is blocking

1. **Spin-off creation** (hub#1671) requires `dcore-control-plane/package.json`
   to list `distributed-core@^X` as a real npm dependency. A filesystem path
   across two separate repos is not a valid long-term dependency.
2. **Consumer CI/Docker** is currently broken for `websocket-gateway` and
   `live-video-streaming` because `file:../` doesn't resolve inside containers.
   A published artifact fixes this as a side effect.

---

## Options

### A — Publish to npm public registry (npmjs.com)

- Run `npm publish` on every versioned tag (already using `vX.Y.Z` tags).
- Add an `NPM_TOKEN` secret to GitHub Actions.
- Package name: `distributed-core` (or `@dcore/distributed-core` scoped).
- **Cost:** low (30 min setup). **Risk:** low. **Long-term value:** high.
- **Downside:** public registry exposes the package name. The code is MIT-licensable
  but the operator may prefer keeping it private.
- **Pick A if:** you are comfortable making the library publicly visible.

### B — Publish to GitHub Packages (private npm registry)

- Tag `@dcore/distributed-core` under the `connorhoehn` org scope.
- GitHub Packages requires `GITHUB_TOKEN` or a PAT in consumer CI to install.
- Consumers update `package.json` to `"@dcore/distributed-core": "^0.14"` and
  add a `.npmrc` with `registry=https://npm.pkg.github.com`.
- **Cost:** low. **Risk:** low. **Long-term value:** high (private, no public exposure).
- **Downside:** consumer CI pipelines need the `.npmrc` + token wiring before
  they can run `npm install`.
- **Pick B if:** you want the artifact private and the ecosystem already uses
  GitHub Actions (tokens are already available).

### C — Continue with `file:../distributed-core` (status quo)

- No publishing needed. Existing behavior unchanged.
- **Cost:** none. **Risk:** low (for current dev). **Long-term value:** low.
- **Downside:** blocks the spin-off repo permanently. Consumer Docker/CI builds
  remain broken unless every machine has the repos checked out side-by-side.
- **Pick C if:** the spin-off is indefinitely deferred AND consumer Docker builds
  are not a near-term priority.

### D — `npm link` alias (local workaround, not a real publish)

- `npm link` makes `distributed-core` available globally on a single machine.
- **Cost:** near-zero. **Risk:** med (breaks CI, Docker, remote devs). **Long-term value:** low.
- Not recommended — same fundamental issue as file: path, just slightly more
  ergonomic locally.

---

## Recommendation

**Option B — GitHub Packages private registry.**

GitHub Packages keeps the library private while making it installable in CI and
Docker. `GITHUB_TOKEN` is automatically available in every GitHub Actions workflow
so consumer CI setup is a `.npmrc` file (3 lines) rather than a secret rotation.
The spin-off repo can depend on the package from day one.

Six months out: if the project becomes open-source or the operator wants npmjs.com
discoverability, migrating from GitHub Packages → npmjs.com is a one-line registry
change in the publish step and a `.npmrc` update in consumers.

---

## Implementation plan (if operator chooses A or B)

1. Set `"name": "distributed-core"` (Option A) or `"name": "@dcore/distributed-core"`
   (Option B) in `package.json`. Current name is already `"distributed-core"`.
2. Add `publishConfig` to `package.json`:
   - Option A: `"publishConfig": { "access": "public" }`
   - Option B: `"publishConfig": { "registry": "https://npm.pkg.github.com" }`
3. Add `NPM_TOKEN` (A) or use `GITHUB_TOKEN` (B) secret to repo settings.
4. Add publish step to `.github/workflows/release.yml` (operator handles CI files
   per hard rule — agent provides the YAML but does NOT commit it):
   ```yaml
   - run: npm publish
     env:
       NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}  # or NPM_TOKEN for option A
   ```
5. Tag the next release (`v0.14.3` or `v0.15.0`) to trigger publish.
6. Update `websocket-gateway` and `live-video-streaming` to use the new package
   coordinate (handoffs to those agents).
7. Proceed with `dcore-control-plane` repo skeleton (hub#1671).

Estimated effort: **S** (the agent does steps 1–3; operator handles step 4).

---

## Files to change (if approved)

- `package.json`: `publishConfig` block + potentially `name` scope change.
- Consumer `package.json` files: `file:../distributed-core` → `distributed-core@^0.14`.
- Consumer `.npmrc` files (Option B only).

The agent will NOT change `.github/workflows/` — those stay under operator control.
