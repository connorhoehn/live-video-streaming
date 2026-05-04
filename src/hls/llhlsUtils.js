// LL-HLS utility: inject #EXT-X-SERVER-CONTROL into generated playlists
// so clients know they can use blocking reload (?_HLS_msn=N&_HLS_part=M).
// FFmpeg 7.1 with -ldash 1 produces #EXT-X-PART tags but doesn't add the
// SERVER-CONTROL directive — we inject it post-write when the playlist
// is served (see hls.js playlist route).

const fs = require('fs');
const path = require('path');

/**
 * Inject #EXT-X-SERVER-CONTROL into an HLS playlist if not already present.
 * @param {string} playlistText - Raw m3u8 content
 * @returns {string} Modified playlist with SERVER-CONTROL directive
 */
function injectServerControl(playlistText) {
  if (playlistText.includes('#EXT-X-SERVER-CONTROL')) {
    return playlistText;
  }

  const lines = playlistText.split('\n');
  const output = [];
  let injected = false;

  for (const line of lines) {
    output.push(line);
    // Inject after #EXT-X-VERSION or #EXT-X-TARGETDURATION
    if (!injected && (line.startsWith('#EXT-X-VERSION') || line.startsWith('#EXT-X-TARGETDURATION'))) {
      output.push('#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,CAN-SKIP-UNTIL=6.0,PART-HOLD-BACK=1.0');
      injected = true;
    }
  }

  return output.join('\n');
}

/**
 * Add #EXT-X-PRELOAD-HINT to the end of the playlist (before #EXT-X-ENDLIST)
 * to signal the next partial/segment URI for prefetch.
 * @param {string} playlistText - Raw m3u8 content
 * @param {string} nextPartUri - URI of the next partial segment
 * @returns {string} Modified playlist
 */
function injectPreloadHint(playlistText, nextPartUri) {
  if (!nextPartUri) return playlistText;

  const lines = playlistText.split('\n');
  const output = [];
  let inserted = false;

  for (const line of lines) {
    if (!inserted && line.startsWith('#EXT-X-ENDLIST')) {
      output.push(`#EXT-X-PRELOAD-HINT:TYPE=PART,URI="${nextPartUri}"`);
      inserted = true;
    }
    output.push(line);
  }

  if (!inserted && output.length > 0) {
    // Insert before last line (EOF)
    output.splice(output.length - 1, 0, `#EXT-X-PRELOAD-HINT:TYPE=PART,URI="${nextPartUri}"`);
  }

  return output.join('\n');
}

/**
 * Watch a playlist file and inject LL-HLS directives whenever it updates.
 * @param {string} playlistPath - Absolute path to playlist.m3u8
 * @param {object} options - { enabled: boolean }
 */
function watchAndInject(playlistPath, options = {}) {
  if (!options.enabled) return null;

  const watcher = fs.watch(playlistPath, { persistent: false }, (eventType) => {
    if (eventType !== 'change') return;

    try {
      const raw = fs.readFileSync(playlistPath, 'utf8');
      const withControl = injectServerControl(raw);
      if (withControl !== raw) {
        fs.writeFileSync(playlistPath, withControl, 'utf8');
      }
    } catch (_) {
      // File may be mid-write; ignore and catch on next event
    }
  });

  return watcher;
}

module.exports = {
  injectServerControl,
  injectPreloadHint,
  watchAndInject
};
