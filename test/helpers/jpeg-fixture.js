'use strict';

// A minimal well-formed JPEG header for tests: SOI, a baseline SOF0 segment
// carrying the frame size, a marker byte to tell frames apart, EOI. Enough
// for code that checks completeness and reads the size; not decodable.

function jpegFixture({ width = 1280, height = 720, tag = 0 } = {}) {
  const sof = Buffer.from([
    0xFF, 0xC0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xFF, height & 0xFF,
    (width >> 8) & 0xFF, width & 0xFF,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]);
  const com = Buffer.from([0xFF, 0xFE, 0x00, 0x03, tag & 0xFF]);
  return Buffer.concat([Buffer.from([0xFF, 0xD8]), sof, com, Buffer.from([0xFF, 0xD9])]);
}

module.exports = { jpegFixture };
