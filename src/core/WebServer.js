const log = require('../log').child({ subsystem: 'webserver' });
const express = require('express');
const path = require('path');
const cors = require('cors');
const http = require('http');

class WebServer {
  constructor(config) {
    // Use ?? not || so an explicit port=0 (ephemeral) survives — `||`
    // would silently rebind to 2020 and collide on the operator's host.
    this.port = config.port ?? 2020;
    this.app = express();
    this.server = null;

    this.setupMiddleware();
    this.setupRoutes();
  }

  setupMiddleware() {
    this.app.use(cors());
    this.app.use(express.json());
    this.app.use(express.urlencoded({ extended: true }));
  }

  setupRoutes() {
    // Serve Socket.IO client from node_modules (browsers may request it)
    this.app.use('/socket.io', express.static(path.join(__dirname, '../../node_modules/socket.io/client-dist')));

    // Serve MediaSoup client from node_modules
    this.app.use('/mediasoup-client', express.static(path.join(__dirname, '../../node_modules/mediasoup-client/lib')));

    // Health check endpoint
    this.app.get('/health', (req, res) => {
      res.json({
        status: 'healthy',
        service: 'web-server',
        timestamp: new Date().toISOString()
      });
    });

    // Load-balancing stats — stub kept for API surface compatibility
    this.app.get('/api/load-balancing-stats', (req, res) => {
      res.json({ totalConnections: 0, nodeStats: [] });
    });

    // The canonical UI is the React app in ui/ (port 5199).
    // This server (port 2020) handles only API and WebSocket traffic.
    this.app.get('/', (req, res) => {
      res.status(200).json({ service: 'live-video-streaming', ui: 'http://localhost:5199' });
    });
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer(this.app);
      this.server.listen(this.port, (err) => {
        if (err) {
          reject(err);
        } else {
          log.info(`Web server running on port ${this.port}`);
          resolve(this.server);
        }
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => {
          log.info('Web server stopped');
          resolve();
        });
      } else {
        resolve();
      }
    });
  }

  getApp() {
    return this.app;
  }

  getServer() {
    return this.server;
  }
}

module.exports = WebServer;

// If this file is run directly, start the web server
if (require.main === module) {
  const webServer = new WebServer({ port: process.env.PORT || 2020 });

  webServer.start()
    .then(() => log.info('Web server started successfully'))
    .catch((error) => {
      log.error('Failed to start web server:', error);
      process.exit(1);
    });

  const shutdown = async (signal) => {
    log.info(`Received ${signal}, shutting down gracefully...`);
    try {
      await webServer.stop();
      log.info('Web server shut down successfully');
      process.exit(0);
    } catch (error) {
      log.error('Error during shutdown:', error);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
