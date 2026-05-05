module.exports = () => (req, res) => {
  const servers = [];
  if (process.env.TURN_PUBLIC_URL) {
    servers.push({
      urls: process.env.TURN_PUBLIC_URL,
      username: process.env.TURN_PUBLIC_USER || '',
      credential: process.env.TURN_PUBLIC_PASS || ''
    });
  }
  res.json({
    iceServers: servers.length ? servers : [{ urls: 'stun:stun.l.google.com:19302' }],
    iceTransportPolicy: process.env.ICE_TRANSPORT_POLICY || 'all'
  });
};
