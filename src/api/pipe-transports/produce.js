const log = require('../../log').child({ subsystem: 'api-pipe' });

// Produce on pipe transport endpoint
module.exports = (transportManager) => async (req, res) => {
  try {
    const { transportId } = req.params;
    const { producerId } = req.body;

    if (!producerId) {
      return res.status(400).json({ error: 'Missing producerId' });
    }

    // Get producer from transport manager
    const producer = transportManager.getProducerById(producerId);
    if (!producer) {
      return res.status(404).json({ error: `Producer ${producerId} not found` });
    }

    // Get pipe transport from transport manager
    const pipeTransport = transportManager.getPipeTransport(transportId);
    if (!pipeTransport) {
      return res.status(404).json({ error: `Pipe transport ${transportId} not found` });
    }

    // Create producer through transport manager
    const pipeProducer = await transportManager.createPipeProducer(transportId, { producerId });

    log.info(`🚇 [PIPE] Created pipe producer ${pipeProducer.id} from producer ${producerId}`);
    res.status(200).json({ id: pipeProducer.id });
  } catch (error) {
    log.error('Error creating pipe producer:', error);
    res.status(500).json({ error: error.message });
  }
};
