// Shared UDP-port reservation helper.
//
// 2026-06-02 silent-crash fix (originally in RecordingManager): discover a
// free UDP port via dgram. The earlier implementation used
// `net.createServer().listen(0)`, which probes TCP — a port can be free on
// TCP and in-use on UDP. The TCP-probe form silently produced 0-byte
// recordings when mediasoup's RTP egress targeted a port the OS was no
// longer accepting datagrams on. Same data-loss class hit thumbnails and
// taps before they were migrated to this helper.
//
// `reserveFreeUdpPort()` HOLDS the dgram socket open and returns it
// alongside the port so the caller can keep the port reserved until
// ffmpeg is ready to bind, then call `release()` right before spawn. This
// closes a TOCTOU window where concurrent recording starts (or taps /
// mediasoup workers cycling ephemeral ports) would race and grab the
// port out from under ffmpeg — ffmpeg would then silently sit waiting
// for RTP that mediasoup is sending to a port the OS now considers "no
// one listening on".
//
// Callers MUST call `release()` (or `socket.close()`) when done. Callers
// are also responsible for releasing if they bail before spawning ffmpeg,
// else the port leaks.

const dgram = require('dgram');

function reserveFreeUdpPort() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', reject);
    sock.bind(0, '127.0.0.1', () => {
      const port = sock.address().port;
      resolve({
        port,
        release() { try { sock.close(); } catch (_) {} },
      });
    });
  });
}

// Back-compat shim — some sites just want the port number. Less safe (no
// reservation window), but keeps the signature for tests that mock it.
function pickFreeUdpPort() {
  return reserveFreeUdpPort().then(({ port, release }) => { release(); return port; });
}

module.exports = { reserveFreeUdpPort, pickFreeUdpPort };
