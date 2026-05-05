module.exports = (dependencies) => (req, res) => {
  const clientCount = dependencies.webSocketHandler ?
    dependencies.webSocketHandler.getClientCount() : 0;
  res.json({ count: clientCount });
};
