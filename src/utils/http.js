const log = require('../log').child({ subsystem: 'http-util' });
const http = require('http');
const https = require('https');
const { URL } = require('url');

// ---------------------------------------------------------------------------
// Circuit Breaker
// ---------------------------------------------------------------------------
const CIRCUIT_STATES = {
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
  HALF_OPEN: 'HALF_OPEN',
};

class CircuitBreaker {
  /**
   * @param {object} opts
   * @param {number} opts.failureThreshold - consecutive failures before opening (default 5)
   * @param {number} opts.resetTimeout     - ms to wait before moving from OPEN -> HALF_OPEN (default 30000)
   */
  constructor({ failureThreshold = 5, resetTimeout = 30000 } = {}) {
    this.failureThreshold = failureThreshold;
    this.resetTimeout = resetTimeout;
    // Map<string, { state, failures, lastFailureTime }>
    this._circuits = new Map();
  }

  _getCircuit(key) {
    if (!this._circuits.has(key)) {
      this._circuits.set(key, {
        state: CIRCUIT_STATES.CLOSED,
        failures: 0,
        lastFailureTime: 0,
      });
    }
    return this._circuits.get(key);
  }

  /**
   * Returns true when a request is allowed to proceed.
   * Transitions OPEN -> HALF_OPEN when the resetTimeout has elapsed.
   */
  canRequest(key) {
    const circuit = this._getCircuit(key);

    if (circuit.state === CIRCUIT_STATES.CLOSED || circuit.state === CIRCUIT_STATES.HALF_OPEN) {
      return true;
    }

    // OPEN — check whether enough time has elapsed to probe
    if (Date.now() - circuit.lastFailureTime >= this.resetTimeout) {
      circuit.state = CIRCUIT_STATES.HALF_OPEN;
      return true;
    }

    return false;
  }

  recordSuccess(key) {
    const circuit = this._getCircuit(key);
    circuit.failures = 0;
    circuit.state = CIRCUIT_STATES.CLOSED;
  }

  recordFailure(key) {
    const circuit = this._getCircuit(key);
    circuit.failures += 1;
    circuit.lastFailureTime = Date.now();

    if (circuit.failures >= this.failureThreshold) {
      circuit.state = CIRCUIT_STATES.OPEN;
    }
  }

  getState(key) {
    return this._getCircuit(key).state;
  }

  getStats() {
    const stats = {};
    for (const [key, circuit] of this._circuits) {
      stats[key] = {
        state: circuit.state,
        failures: circuit.failures,
        lastFailureTime: circuit.lastFailureTime,
      };
    }
    return stats;
  }
}

// Singleton instance shared across the application
const circuitBreaker = new CircuitBreaker();
exports.circuitBreaker = circuitBreaker;
exports.CircuitBreaker = CircuitBreaker;

// ---------------------------------------------------------------------------
// HTTP request helper
// ---------------------------------------------------------------------------
exports.makeHttpRequest = (urlOrOptions, bodyOrOptions = {}) => {
  return new Promise((resolve, reject) => {
    let requestOptions;
    let timeout;
    let isHttps;

    // Handle both parameter styles
    if (typeof urlOrOptions === 'string') {
      // New style: makeHttpRequest(url, options)
      const urlObj = new URL(urlOrOptions);
      isHttps = urlObj.protocol === 'https:';
      timeout = bodyOrOptions.timeout != null ? bodyOrOptions.timeout : 10000;

      requestOptions = {
        hostname: urlObj.hostname,
        port: urlObj.port,
        path: urlObj.pathname + urlObj.search,
        method: bodyOrOptions.method || 'GET',
        headers: {
          'Content-Type': 'application/json',
          ...bodyOrOptions.headers,
        },
      };
    } else {
      // Old style: makeHttpRequest(options, body)
      isHttps = urlOrOptions.protocol === 'https:';
      timeout = urlOrOptions.timeout != null ? urlOrOptions.timeout : 10000;

      requestOptions = {
        hostname: urlOrOptions.hostname,
        port: urlOrOptions.port,
        path: urlOrOptions.path,
        method: urlOrOptions.method || 'GET',
        headers: {
          'Content-Type': 'application/json',
          ...urlOrOptions.headers,
        },
      };
    }

    // The scheme picks the module; an explicit port 443 also means TLS (the
    // options-object form often omits `protocol`). Selecting on the port
    // alone sent https:// URLs on the default port as plaintext to :80.
    const port = requestOptions.port;
    const httpModule = (isHttps || port === 443 || port === '443') ? https : http;
    const circuitKey = `${requestOptions.hostname}:${requestOptions.port || (httpModule === https ? 443 : 80)}`;

    // Circuit breaker: reject immediately if circuit is open
    if (!circuitBreaker.canRequest(circuitKey)) {
      return reject(
        new Error(`Circuit breaker is OPEN for ${circuitKey} — requests are temporarily blocked`)
      );
    }

    const req = httpModule.request(requestOptions, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {

        try {
          circuitBreaker.recordSuccess(circuitKey);
          resolve(data);
        } catch (e) {
          circuitBreaker.recordFailure(circuitKey);
          reject(e);
        }
      });
    });

    req.setTimeout(timeout, () => {
      req.destroy();
      circuitBreaker.recordFailure(circuitKey);
      reject(new Error(`Request timeout after ${timeout}ms to ${circuitKey}`));
    });

    req.on('error', (err) => {
      circuitBreaker.recordFailure(circuitKey);
      reject(err);
    });

    // Handle body data
    const bodyData = typeof urlOrOptions === 'string' ? bodyOrOptions.body : bodyOrOptions;
    if (bodyData) {
      const bodyString = typeof bodyData === 'string' ? bodyData : JSON.stringify(bodyData);
      // console.log(`[HTTP] Sending body:`, {
      //   type: typeof bodyData,
      //   length: bodyString.length,
      //   content: bodyString
      // });
      req.write(bodyString);
    }

    req.end();
  });
};

exports.retryOperation = async (operation, maxRetries = 3, delay = 1000) => {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      log.warn({ attempt, maxRetries, err: error.message }, 'retry operation attempt failed');
      if (attempt === maxRetries) throw error;
      await new Promise((res) => setTimeout(res, delay * attempt));
    }
  }
};
