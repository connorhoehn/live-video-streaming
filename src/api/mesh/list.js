// GET /api/mesh/pipe/producers
// Returns the set of producers piped INTO this node (i.e. originated elsewhere).
// Each entry maps localPipedProducerId -> { sourceNodeId, originalProducerId, kind, roomId, participantId }.
module.exports = ({ meshPipeManager }) => (req, res) => {
  if (!meshPipeManager) return res.json({});
  const out = {};
  for (const [id, info] of meshPipeManager.pipedProducers.entries()) {
    out[id] = info;
  }
  res.json(out);
};
