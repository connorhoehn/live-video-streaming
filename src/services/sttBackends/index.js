'use strict';

// STT backend factory. Select via STT_BACKEND env: none|whisper|vosk|aws-transcribe

function createBackend(name, opts) {
  switch ((name || process.env.STT_BACKEND || 'none').toLowerCase()) {
    case 'whisper':
      return new (require('./whisper'))(opts);
    case 'aws-transcribe':
    case 'aws':
      return new (require('./awsTranscribe'))(opts);
    case 'none':
    default:
      return new (require('./none'))();
  }
}

module.exports = { createBackend };
