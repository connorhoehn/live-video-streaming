// Centralised feature-flag registry for the distributed-core migration.
//
// Today, ad-hoc `process.env.SOMETHING === 'true'` checks are scattered
// throughout the codebase. The migration plan in
// docs/proposals/distributed-core-integration introduces seven distinct
// flags across four phases; this module is the single place where they
// are parsed and validated.
//
// IMPORTANT: this module exposes parsed values at require-time. Tests that
// flip env vars must `delete require.cache[require.resolve('./flags')]`
// before re-requiring.

function flag(name, defaultValue) {
  const v = process.env[name];
  if (v == null) return defaultValue;
  const t = String(v).toLowerCase();
  return t === 'on' || t === 'true' || t === '1' || t === 'yes';
}

function strFlag(name, defaultValue, allowed) {
  const v = process.env[name];
  if (v == null) return defaultValue;
  if (allowed && !allowed.includes(v)) {
    throw new Error(`flags: ${name}=${v} not in [${allowed.join(',')}]`);
  }
  return v;
}

module.exports = {
  COORDINATION_KERNEL:        flag('COORDINATION_KERNEL', false),
  COORDINATION_MEMBERSHIP:    flag('COORDINATION_MEMBERSHIP', false),
  COORDINATION_OWNERSHIP:     flag('COORDINATION_OWNERSHIP', false),
  COORDINATION_PLACEMENT:     strFlag('COORDINATION_PLACEMENT', 'local', ['local','hash','least-loaded']),
  COORDINATION_WORKERS:       flag('COORDINATION_WORKERS', false),
  COORDINATION_WAL:           flag('COORDINATION_WAL', false),
  COORDINATION_RECORDINGS_S3: flag('COORDINATION_RECORDINGS_S3', false),
  // Feature toggles outside the distributed-core migration plan; centralized
  // here so /api/admin/flags surfaces them alongside the COORDINATION_* set.
  HLS_INBAND_METADATA_ENABLED: flag('HLS_INBAND_METADATA_ENABLED', false),
  RECORDING_GC_ENABLED:        flag('RECORDING_GC_ENABLED', false),
  WHEP_REQUIRE_AUTH:           flag('WHEP_REQUIRE_AUTH', false),
  IS_COORDINATOR:              flag('IS_COORDINATOR', false),
};

function intFlag(name, defaultValue, min, max) {
  const v = process.env[name];
  if (v == null) return defaultValue;
  const n = parseInt(v, 10);
  if (isNaN(n)) throw new Error(`flags: ${name}=${v} is not an integer`);
  if (min != null && n < min) throw new Error(`flags: ${name}=${n} < min(${min})`);
  if (max != null && n > max) throw new Error(`flags: ${name}=${n} > max(${max})`);
  return n;
}

module.exports.MAX_CONNECTIONS = intFlag('MAX_CONNECTIONS', 200, 1, 10000);
module.exports.MAX_CONNECTIONS_READINESS_THRESHOLD = 0.8;
