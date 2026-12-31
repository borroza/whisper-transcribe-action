'use strict';

// Writes one small silent WAV (2 s) for the live CI call. Keeps no key and calls nothing.
const fs = require('node:fs');
const path = require('node:path');
const sampleRate = 8000;
const seconds = 2;
const dataSize = sampleRate * seconds * 2;
const header = Buffer.alloc(44);
header.write('RIFF', 0, 'ascii');
header.writeUInt32LE(36 + dataSize, 4);
header.write('WAVE', 8, 'ascii');
header.write('fmt ', 12, 'ascii');
header.writeUInt32LE(16, 16);
header.writeUInt16LE(1, 20);
header.writeUInt16LE(1, 22);
header.writeUInt32LE(sampleRate, 24);
header.writeUInt32LE(sampleRate * 2, 28);
header.writeUInt16LE(2, 32);
header.writeUInt16LE(16, 34);
header.write('data', 36, 'ascii');
header.writeUInt32LE(dataSize, 40);
fs.mkdirSync(path.join('audio'), { recursive: true });
fs.writeFileSync(path.join('audio', 'silence-2s.wav'), Buffer.concat([header, Buffer.alloc(dataSize)]));
