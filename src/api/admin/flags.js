// Read-only admin endpoint that returns the parsed feature-flag values
// for this pod. Useful for verifying per-pod state during the staged
// distributed-core migration described in
// docs/proposals/distributed-core-integration.

const flags = require('../../config/flags');

module.exports = () => {
  return (req, res) => {
    // The flags module is parsed at require-time, so we just expose its
    // current export. We spread into a fresh object so callers can't see
    // anything that gets attached to the cached module.exports later.
    res.json({ ...flags });
  };
};
