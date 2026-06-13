# Git Stash Archive — 2026-06-13

Three orphaned WIP stashes were archived and dropped on 2026-06-13 as part of
Wave 8 dead-code cleanup (audit item #4). All three were superseded by landed
work; none carried unique context that isn't already recorded in commits or hub
tasks.

---

## stash@{0} — `lvs-react visibility-recovery refresh on tab refocus`

**Commit SHA before drop:** `ec058f9f651a742a1b0b61c6ed021035b3803037`

**Branch:** WIP on main: 8329fcb feat(lvs-react): visibility-recovery refresh on tab refocus

**Files touched:**
- `src/api/cluster/singletons.js` (+81)
- `src/cluster/singletons.js` (+62)
- `src/handlers/api/index.js` (-6/+11)
- `test/api-cluster-singletons.test.js` (+306)

**Status:** Superseded. The singletons API work landed in the `singletons.js`
overhaul (LeasedKVLock migration). Check `src/api/cluster/singletons.js` — the
file was either re-shipped in a later commit or intentionally not created. If
the endpoint surface is needed, re-derive from hub task (do not restore stash).

---

## stash@{1} — `RebalancePolicy import probe`

**Commit SHA before drop:** `cf8cbbb394ec20728cc1ff166ceaa79cb9284566`

**Branch:** On main (probe added mid-session)

**Files touched:**
- `src/app.js` (+2/-1)

**Status:** Reference-only broken stub. `distributed-core@0.39.0` does not
export `RebalancePolicy` — only `RebalanceManager` is exported. The probe was
kept as a bookmark for the 0.39.0→0.40.x API gap. If RebalancePolicy surface
is needed, check dcore changelog for the correct import path; do not restore
this stash.

---

## stash@{2} — `hub#1229 WHIP-authoritative WIP`

**Commit SHA before drop:** `4ed0bcc29156e823dace13bd73416872ffbf9a79`

**Branch:** On main (~70% complete WIP)

**Files touched:**
- `src/api/channels/index.js` (+51/-5)
- `src/cluster/channel-ownership-router.js` (+19/-3)
- `src/observability/metrics.js` (+8/-2)

**Status:** Superseded. The WHIP-authoritative claim flow was completed in a
later session and landed via the middleware 307 path
(`src/api/channels/index.js:800-844`). This stash's partial implementation
predates that landing and should not be restored.

---

*Stashes were dropped via `git stash drop stash@{2}`, `git stash drop stash@{1}`,
`git stash drop stash@{0}` (in reverse order to avoid re-indexing).*
