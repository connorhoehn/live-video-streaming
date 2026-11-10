/**
 * Read the router `mediaCodecs` list straight out of src/app.js so codec
 * tests exercise the list production actually registers (it is an inline
 * literal inside the mediasoup config, not an export).
 */

'use strict';

const fs = require('fs');
const path = require('path');

function loadRouterMediaCodecs() {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'app.js'), 'utf8');
  const marker = 'mediaCodecs: [';
  const start = src.indexOf(marker);
  if (start < 0) throw new Error('mediaCodecs literal not found in src/app.js');
  const open = start + marker.length - 1;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        // The literal is plain data (objects, strings, numbers, comments).
        // eslint-disable-next-line no-new-func
        return new Function(`return ${src.slice(open, i + 1)};`)();
      }
    }
  }
  throw new Error('unterminated mediaCodecs literal in src/app.js');
}

module.exports = { loadRouterMediaCodecs };
