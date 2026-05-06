# @local-ivs/player

A small browser-side SDK that mirrors the public surface of AWS's
[`amazon-ivs-player`](https://www.npmjs.com/package/amazon-ivs-player), but
plays HLS streams from a local backend (e.g. `…/api/channels/<arn>/hls/playlist.m3u8`).

Under the hood it uses [`hls.js`](https://github.com/video-dev/hls.js/) as a
peer dependency on browsers with MSE, and falls back to native HLS playback
(Safari, iOS) when MSE is not available.

## Install

```bash
npm install @local-ivs/player hls.js
```

`hls.js` is a peer dependency. It is **optional** — if it is missing, the player
will still work in browsers with native HLS support (Safari).

## Migration from `amazon-ivs-player`

```js
// Before (AWS):
import { create, MediaPlayer, PlayerEventType } from 'amazon-ivs-player';
if (!MediaPlayer.isPlayerSupported) { /* fallback */ }
const player = create();
player.attachHTMLVideoElement(document.getElementById('video'));
player.load('https://...m3u8');

// After:
import { MediaPlayer, PlayerEventType } from '@local-ivs/player';
const player = new MediaPlayer();
player.attachHTMLVideoElement(document.getElementById('video'));
player.load('http://localhost:3001/api/channels/<arn>/hls/playlist.m3u8');
```

The `create()` factory is also exported for drop-in compatibility:

```js
import { create } from '@local-ivs/player';
const player = create();
```

## API

### `class MediaPlayer`

| Method                              | Notes                                                                 |
| ----------------------------------- | --------------------------------------------------------------------- |
| `new MediaPlayer()`                 | Construct a player. No I/O until `load()`.                            |
| `attachHTMLVideoElement(videoEl)`   | Bind to a `<video>` element. Required before `load()`.                |
| `load(url)`                         | Begin loading an HLS playlist. Returns a `Promise`.                   |
| `play()` / `pause()`                | Standard playback control. `play()` returns the underlying promise.   |
| `setVolume(v)` / `getVolume()`      | Volume in `[0, 1]`.                                                   |
| `setMuted(b)` / `isMuted()`         | Mute toggle.                                                          |
| `getQualities()`                    | Array of `{ name, bitrate, height, width, codecs, framerate, index }`.|
| `setQuality(q)`                     | Quality object, `index` number, name string, or `'auto'` / `-1`.      |
| `addEventListener(type, handler)`   | Subscribe to player events.                                           |
| `removeEventListener(type, handler)`| Unsubscribe.                                                          |
| `delete()`                          | Tear down hls.js + listeners.                                         |
| `MediaPlayer.isPlayerSupported`     | `true` if MSE or native HLS is available.                             |

### Events (`PlayerEventType`)

| Constant                              | Payload                                              |
| ------------------------------------- | ---------------------------------------------------- |
| `PlayerEventType.PLAYING`             | none                                                 |
| `PlayerEventType.IDLE`                | none                                                 |
| `PlayerEventType.READY`               | none                                                 |
| `PlayerEventType.BUFFERING`           | none                                                 |
| `PlayerEventType.ENDED`               | none                                                 |
| `PlayerEventType.ERROR`               | `{ type, code, message, fatal }`                     |
| `PlayerEventType.STATE_CHANGED`       | `{ state, previous }` (see `PlayerState`)            |
| `PlayerEventType.QUALITY_CHANGED`     | a quality object from `getQualities()`               |

### `PlayerState` enum

`IDLE`, `READY`, `BUFFERING`, `PLAYING`, `ENDED`.

### `ErrorType` constants

`ERROR_NOT_AVAILABLE`, `ERROR_NETWORK`, `ERROR_MEDIA`, `ERROR_AUTHORIZATION`,
`ERROR_INTERNAL`, `ERROR_UNKNOWN`.

## Example

```js
import {
  MediaPlayer,
  PlayerEventType,
  PlayerState,
} from '@local-ivs/player';

const player = new MediaPlayer();
player.attachHTMLVideoElement(document.getElementById('video'));

player.addEventListener(PlayerEventType.STATE_CHANGED, ({ state }) => {
  console.log('state ->', state);
});
player.addEventListener(PlayerEventType.ERROR, (err) => {
  console.error('player error', err);
});

await player.load(
  'http://localhost:3001/api/channels/arn:local:channel/local/my-channel/hls/playlist.m3u8'
);
player.setMuted(true);
await player.play();
```

## Session resilience

### Pod restarts and reconnect behavior

When the backend pod serving your HLS session restarts (e.g., during a rolling update), the playlist endpoint returns 404 until a new publisher connects. The player handles this automatically via hls.js's built-in error recovery:

- **Automatic retry**: On fatal `NETWORK_ERROR` (including 404 responses), hls.js retries the playlist fetch with exponential backoff
- **No manual intervention needed**: The player continues retrying until the stream becomes available again
- **Graceful drain**: Backend pods release ownership claims before shutdown, minimizing disruption during rolling updates

This behavior aligns with the AWS IVS Player SDK — brief network disruptions are transparent to the application. For extended outages, listen to `PlayerEventType.ERROR` events and implement application-specific UI feedback.

## Smoke test

A static page is included at `test/smoke.html`. Open it directly in a browser
(no build needed). You can pass a playlist URL via the input field or via the
`?url=` query string. Make sure your backend exposes the playlist with CORS
enabled.
