# MediaSoup Multi-Node Live Video Streaming

**How to Run:**

1. Install dependencies:
   ```bash
   npm i
   ```
2. Start all servers:
   ```bash
   node scripts/start-all.js
   ```
3. (Optional) Pre-initialize mesh pipe links:
   ```bash
   node scripts/init-pipe-links.js
   ```
   Pipe transports are now created on-demand during fan-out, so this step is no longer required. Running it pre-creates the links for slightly faster initial fan-out.

A distributed SFU (Selective Forwarding Unit) system built with MediaSoup, featuring three SFU nodes, a simple web-based test interface, and a shared external Redis instance for coordination.

## 🏗️ Architecture

```
           ┌────────────────────────────┐
           │        Coordinator         │
           │ (Ports 4000, 4001, 2020)   │
           └───────┬───────────┬────────┘
                   │           │
   ┌───────────────┴─────┬─────┴───────────────┐
   ▼                     ▼                     ▼
┌───────────────┐   ┌───────────────┐   ┌───────────────┐
│  SFU Node 1   │   │  SFU Node 2   │   │  SFU Node 3   │
│  (Port 3001)  │   │  (Port 3002)  │   │  (Port 3003)  │
└───────┬───────┘   └───────┬───────┘   └───────┬───────┘
        │                   │                   │
        └──────────┬────────┴──────────┬────────┘
                   ▼                   ▼
              ┌────────────────────────────┐
              │      External Redis        │
              │      (default: 6377)       │
              └────────────────────────────┘
```

- All SFU nodes and the Coordinator use a shared external Redis instance for mesh state and coordination.
- The Coordinator manages the cluster, mesh, and web interface (http://localhost:2020/index.html).
- Each SFU node runs on its own port (3001, 3002, 3003).

## Test Interface

Open the test dashboard at:

- http://localhost:2020/index.html

## AWS SDK shim

For a drop-in-style replacement of `@aws-sdk/client-ivs` /
`@aws-sdk/client-ivs-realtime` that targets this cluster, see
[`sdk-shim/`](./sdk-shim/) (`@local-ivs/sdk-shim`).

## License

MIT License - see LICENSE file for details

---

**Happy Streaming! 🎥**
