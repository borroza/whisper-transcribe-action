'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const action = require('..');

// --- Helpers ----------------------------------------------------------------

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `whisper-${prefix}-`));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// A PCM WAV file: 44 bytes of header plus `seconds` of silence.
function makeWav(file, seconds, { sampleRate = 8000, channels = 1, bitsPerSample = 16 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const dataSize = Math.round(seconds * byteRate);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE((channels * bitsPerSample) / 8, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);
  fs.writeFileSync(file, Buffer.concat([header, Buffer.alloc(dataSize)]));
}

// Splits a multipart body into { name -> { value, filename } }.
function parseMultipart(body, contentType) {
  const boundary = /boundary=(.+)$/.exec(contentType)[1];
  const parts = {};
  const text = body.toString('latin1');
  for (const chunk of text.split(`--${boundary}`).slice(1, -1)) {
    const [head, ...rest] = chunk.split('\r\n\r\n');
    const value = rest.join('\r\n\r\n').replace(/\r\n$/, '');
    const name = /name="([^"]+)"/.exec(head)[1];
    const filename = /filename="([^"]+)"/.exec(head);
    parts[name] = filename ? { filename: filename[1], value: Buffer.from(value, 'latin1') } : { value };
  }
  return parts;
}

const lastRequest = () => mock.requests[mock.requests.length - 1];

// --- Mock endpoint ----------------------------------------------------------

const mock = { server: null, baseUrl: '', requests: [], codes: [] };

before(async () => {
  mock.server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      mock.requests.push({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body,
        parts: /multipart/.test(req.headers['content-type'] || '') ? parseMultipart(body, req.headers['content-type']) : {},
      });
      const mode = req.headers['x-mock'] || 'ok';
      if (mode === '429' && !mock.codes.includes('429')) {
        mock.codes.push('429');
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        return;
      }
      const format = (mock.requests.at(-1).parts.response_format || {}).value;
      if (mode === '402') {
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'insufficient funds' } }));
        return;
      }
      if (mode === '413') {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'file too large' } }));
        return;
      }
      const responses = {
        json: [200, { 'content-type': 'application/json' }, JSON.stringify({ text: 'hello world' })],
        text: [200, { 'content-type': 'text/plain' }, 'hello world'],
        srt: [200, { 'content-type': 'text/plain' }, '1\n00:00:00,000 --> 00:00:01,000\nhello world\n'],
        verbose_json: [200, { 'content-type': 'application/json' }, JSON.stringify({ text: 'hello world', segments: [] })],
      };
      const [status, headers, payload] = responses[format] || responses.json;
      res.writeHead(status, headers);
      res.end(payload);
    });
  });
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  mock.baseUrl = `http://127.0.0.1:${mock.server.address().port}/v1`;
});

after(() => new Promise((resolve) => mock.server.close(resolve)));

// --- Glob resolver ----------------------------------------------------------

test('glob: * and ** over a directory tree, sorted, files only', () => {
  const root = makeTempDir('glob');
  try {
    fs.mkdirSync(path.join(root, 'audio', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'audio', 'b.mp3'), 'x');
    fs.writeFileSync(path.join(root, 'audio', 'a.MP3'), 'x');
    fs.writeFileSync(path.join(root, 'audio', 'notes.txt'), 'x');
    fs.writeFileSync(path.join(root, 'audio', 'sub', 'c.mp3'), 'x');
    const names = (pattern) => action.resolveAudioFiles(pattern, root).map((f) => path.relative(root, f).split(path.sep).join('/'));
    assert.deepEqual(names('audio/*.mp3'), process.platform === 'win32' ? ['audio/a.MP3', 'audio/b.mp3'] : ['audio/b.mp3']);
    assert.deepEqual(names('audio/**/*.mp3'), process.platform === 'win32' ? ['audio/a.MP3', 'audio/b.mp3', 'audio/sub/c.mp3'] : ['audio/b.mp3', 'audio/sub/c.mp3']);
    assert.deepEqual(names('audio/*/*.mp3'), ['audio/sub/c.mp3']);
    // `?` matches one character; the extension is case-sensitive where the file system is (Linux).
  assert.deepEqual(names('audio/a.mp?'), process.platform === 'win32' ? ['audio/a.MP3'] : []);
  assert.deepEqual(names('audio/a.MP?'), ['audio/a.MP3']);
    assert.deepEqual(names('audio/b.mp3'), ['audio/b.mp3']);
    assert.deepEqual(names('audio/*.flac'), []);
  } finally {
    cleanup(root);
  }
});

test('glob: refuses "..", absolute paths and empty input', () => {
  const root = makeTempDir('glob-bad');
  try {
    fs.writeFileSync(path.join(root, 'secret.txt'), 'x');
    assert.throws(() => action.resolveAudioFiles('../secret.txt', root), /\.\./);
    assert.throws(() => action.resolveAudioFiles('audio/../../secret.txt', root), /\.\./);
    assert.throws(() => action.resolveAudioFiles('/etc/passwd', root), /absolute/);
    assert.throws(() => action.resolveAudioFiles(path.resolve(root, 'secret.txt'), root), /absolute/);
    assert.throws(() => action.resolveAudioFiles('~/secret.txt', root), /absolute/);
    assert.throws(() => action.resolveAudioFiles('   ', root), /empty/);
    assert.throws(() => action.resolveAudioFiles('missing.mp3', root), /not found/);
    assert.deepEqual(action.resolveAudioFiles('*.mp3', root), []);
  } finally {
    cleanup(root);
  }
});

// --- Cost estimate ----------------------------------------------------------

test('cost: 60 s, 3 s and 90 s are billed as 60, 6 and 90 seconds', () => {
  assert.equal(action.billedSeconds(60), 60);
  assert.equal(action.billedSeconds(3), 6);
  assert.equal(action.billedSeconds(0.2), 6);
  assert.equal(action.billedSeconds(90), 90);
  assert.equal(action.billedSeconds(90.5), 91);
  assert.equal(action.estimateCostUsd('whisper-large-v3-turbo', 60).toFixed(6), '0.000079');
  assert.equal(action.estimateCostUsd('whisper', 60).toFixed(6), '0.000180');
  assert.equal(action.estimateCostUsd('whisper-large-v3-turbo', 3).toFixed(6), '0.000008');
  assert.equal(action.estimateCostUsd('whisper-large-v3-turbo', 3600).toFixed(4), '0.0047');
  assert.equal(action.estimateCostUsd('whisper', 3600).toFixed(4), '0.0108');
  assert.equal(action.estimateCostUsd('other-model', 60), null);
});

test('duration: WAV header, byte-size estimate, billed minimum', () => {
  const root = makeTempDir('dur');
  try {
    const wav = path.join(root, 'a.wav');
    makeWav(wav, 5, { sampleRate: 16000, channels: 2, bitsPerSample: 16 });
    assert.equal(action.readWavDurationSeconds(fs.readFileSync(wav), wav), 5);
    const fromWav = action.estimateDurationSeconds(wav, { useFfprobe: false });
    assert.equal(fromWav.seconds, 5);
    assert.equal(fromWav.source, 'wav header');
    const mp3 = path.join(root, 'b.mp3');
    fs.writeFileSync(mp3, Buffer.alloc(160000, 1));
    const fromSize = action.estimateDurationSeconds(mp3, { useFfprobe: false });
    assert.equal(fromSize.seconds, 10);
    assert.equal(fromSize.source, 'size estimate');
    assert.equal(action.billedSeconds(fromWav.seconds), 6);
  } finally {
    cleanup(root);
  }
});

// --- ffprobe ----------------------------------------------------------------

// A stand-in for ffprobe: prints the number that follows "duration-" in the file
// name, or fails when the name says "fails".
function fakeFfprobe(root, mode) {
  const script = path.join(root, `ffprobe-${mode}.js`);
  const lines = [
    "'use strict';",
    'const file = process.argv[process.argv.length - 1];',
    "const NL = String.fromCharCode(10);",
    "if (/fails/.test(file)) { process.stderr.write('boom'); process.exit(1); }",
    "if (/garbage/.test(file)) { process.stdout.write('N/A' + NL); process.exit(0); }",
    "const m = /duration-([0-9]+(?:[.][0-9]+)?)/.exec(file);",
    "process.stdout.write((m ? m[1] : '0') + NL);",
  ];
  fs.writeFileSync(script, lines.join(String.fromCharCode(10)) + String.fromCharCode(10));
  return [process.execPath, script];
}



test('ffprobe: its duration wins over the WAV header, and is labelled as its source', () => {
  const root = makeTempDir('ffprobe');
  try {
    // The header says 5 s; ffprobe is told 42.5 s: the probe is the authority.
    const wav = path.join(root, 'clip-duration-42.5.wav');
    makeWav(wav, 5);
    const probeCommand = fakeFfprobe(root, 'ok');
    const probed = action.estimateDurationSeconds(wav, { probeCommand });
    assert.equal(probed.seconds, 42.5);
    assert.equal(probed.source, 'ffprobe');
    assert.equal(action.readDurationWithFfprobe(wav, probeCommand), 42.5);
    // The cost follows the probed duration, not the header.
    assert.equal(action.billedSeconds(probed.seconds), 43);
    assert.equal(action.estimateCostUsd('whisper-large-v3-turbo', probed.seconds), (43 / 60) * 0.000079);
  } finally {
    cleanup(root);
  }
});

test('ffprobe: a failing probe, a non-numeric answer or a missing binary fall back to the header', () => {
  const root = makeTempDir('ffprobe-fallback');
  try {
    const wav = path.join(root, 'fails.wav');
    makeWav(wav, 7);
    assert.deepEqual(action.estimateDurationSeconds(wav, { probeCommand: fakeFfprobe(root, 'fails') }), {
      seconds: 7,
      source: 'wav header',
    });
    const garbage = path.join(root, 'garbage.wav');
    makeWav(garbage, 8);
    assert.equal(action.estimateDurationSeconds(garbage, { probeCommand: fakeFfprobe(root, 'garbage') }).source, 'wav header');
    const missing = path.join(root, 'duration-1.wav');
    makeWav(missing, 9);
    assert.equal(
      action.estimateDurationSeconds(missing, { probeCommand: [path.join(root, 'no-such-ffprobe')] }).source,
      'wav header',
    );
  } finally {
    cleanup(root);
  }
});

// --- Multipart and headers --------------------------------------------------

test('multipart body has the field names and the file part', () => {
  const body = action.buildMultipartBody(
    { model: 'whisper', language: 'en', prompt: '', temperature: 0.2, response_format: 'json' },
    'clip.mp3',
    Buffer.from('abc'),
    'BOUNDARY',
  );
  const parts = parseMultipart(body, 'multipart/form-data; boundary=BOUNDARY');
  assert.equal(parts.model.value, 'whisper');
  assert.equal(parts.language.value, 'en');
  assert.equal(parts.temperature.value, '0.2');
  assert.equal(parts.response_format.value, 'json');
  assert.equal(parts.prompt, undefined);
  assert.equal(parts.file.filename, 'clip.mp3');
  assert.deepEqual([...parts.file.value], [97, 98, 99]);
});

test('extra headers: JSON object in, bad input refused', () => {
  assert.deepEqual(action.parseExtraHeaders('{"x-tag":"a","x-n":3}'), { 'x-tag': 'a', 'x-n': '3' });
  assert.deepEqual(action.parseExtraHeaders(''), {});
  assert.throws(() => action.parseExtraHeaders('{bad'), /not valid JSON/);
  assert.throws(() => action.parseExtraHeaders('[1]'), /JSON object/);
  assert.throws(() => action.parseExtraHeaders('{"a":{"b":1}}'), /must be a string/);
});

test('status messages: 402 and insufficient funds are explained, 413 named', () => {
  assert.match(action.describeStatus(402, ''), /insufficient funds/);
  assert.match(action.describeStatus(500, '{"error":"insufficient quota"}'), /insufficient funds/);
  assert.match(action.describeStatus(413, 'x'), /too large/);
  assert.match(action.describeStatus(401, 'x'), /rejected/);
  assert.equal(action.parseRetryAfter({ headers: { get: () => '7' } }), 7);
  assert.equal(action.parseRetryAfter({ headers: { get: () => 'nonsense' } }), null);
});

// --- End-to-end against the mock -------------------------------------------

function withActionEnv(env, fn) {
  const saved = {};
  const keys = Object.keys(env);
  for (const k of keys) saved[k] = process.env[k];
  Object.assign(process.env, env);
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
}

function runAction(root, extraEnv) {
  const env = {
    INPUT_AUDIO: 'audio/*.wav',
    INPUT_BASE_URL: mock.baseUrl,
    INPUT_API_KEY: 'your-key',
    GITHUB_WORKSPACE: root,
    GITHUB_OUTPUT: path.join(root, 'out', 'output.txt'),
    GITHUB_STEP_SUMMARY: path.join(root, 'out', 'summary.md'),
    ...extraEnv,
  };
  fs.mkdirSync(path.join(root, 'out'), { recursive: true });
  return withActionEnv(env, () => action.run({ useFfprobe: false }));
}

function readOutputs(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^([a-z_]+)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

test('end to end: writes transcripts, outputs and a summary', async () => {
  const root = makeTempDir('e2e');
  try {
    fs.mkdirSync(path.join(root, 'audio'));
    makeWav(path.join(root, 'audio', 'one.wav'), 60);
    makeWav(path.join(root, 'audio', 'two.wav'), 3);
    mock.requests.length = 0;
    const result = await runAction(root, {
      INPUT_MODEL: 'whisper-large-v3-turbo',
      INPUT_LANGUAGE: 'en',
      INPUT_EXTRA_HEADERS: '{"x-tag":"ci"}',
    });
    assert.equal(mock.requests.length, 2);
    assert.equal(lastRequest().url, '/v1/audio/transcriptions');
    assert.equal(lastRequest().method, 'POST');
    assert.equal(lastRequest().headers.authorization, 'Bearer your-key');
    assert.equal(lastRequest().headers['x-tag'], 'ci');
    assert.equal(lastRequest().parts.model.value, 'whisper-large-v3-turbo');
    assert.equal(lastRequest().parts.language.value, 'en');
    assert.equal(lastRequest().parts.file.filename, 'two.wav');
    assert.equal(result.rows[0].billed, 60);
    assert.equal(result.rows[1].billed, 6);
    assert.ok(fs.existsSync(path.join(root, 'transcripts', 'one.json')));
    assert.ok(fs.existsSync(path.join(root, 'transcripts', 'two.json')));
    const outputs = readOutputs(path.join(root, 'out', 'output.txt'));
    assert.equal(outputs.transcript, path.join(root, 'transcripts', 'one.json'));
    assert.deepEqual(Object.keys(JSON.parse(outputs.transcripts)), ['audio/one.wav', 'audio/two.wav']);
    assert.equal(outputs.text, 'hello world');
    const summary = fs.readFileSync(path.join(root, 'out', 'summary.md'), 'utf8');
    assert.match(summary, /\| audio\/one\.wav \| 1m 0s \| 60 s \| \$0\.000079/);
    assert.match(summary, /\| audio\/two\.wav \| 0m 3s \| 6 s \| \$0\.000008/);
    assert.doesNotMatch(summary, /your-key/);
  } finally {
    cleanup(root);
  }
});

test('end to end: 429 with Retry-After is retried, then succeeds', async () => {
  const root = makeTempDir('e2e-429');
  try {
    fs.mkdirSync(path.join(root, 'audio'));
    makeWav(path.join(root, 'audio', 'one.wav'), 1);
    mock.requests.length = 0;
    mock.codes.length = 0;
    await runAction(root, { INPUT_EXTRA_HEADERS: '{"x-mock":"429"}' });
    assert.equal(mock.requests.length, 2);
  } finally {
    cleanup(root);
  }
});

test('end to end: text and srt formats give .txt and .srt files', async () => {
  const root = makeTempDir('e2e-fmt');
  try {
    fs.mkdirSync(path.join(root, 'audio'));
    makeWav(path.join(root, 'audio', 'one.wav'), 1);
    await runAction(root, { INPUT_RESPONSE_FORMAT: 'srt', INPUT_OUTPUT_DIR: 'sub' });
    assert.ok(fs.existsSync(path.join(root, 'sub', 'one.srt')));
    await withActionEnv({ INPUT_RESPONSE_FORMAT: 'text' }, () =>
      action.transcribeFile({
        baseUrl: mock.baseUrl,
        apiKey: 'your-key',
        file: path.join(root, 'audio', 'one.wav'),
        model: 'whisper',
        responseFormat: 'text',
        extraHeaders: {},
      }),
    ).then((r) => {
      assert.equal(r.extension, 'txt');
      assert.equal(action.transcriptText(r.body, r.extension), 'hello world');
    });
  } finally {
    cleanup(root);
  }
});

test('end to end: 402, 413 and bad input fail with a clear message, key never printed', async () => {
  const root = makeTempDir('e2e-err');
  try {
    fs.mkdirSync(path.join(root, 'audio'));
    makeWav(path.join(root, 'audio', 'one.wav'), 1);
    const messages = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, ...rest) => {
      messages.push(String(chunk));
      return originalWrite(chunk, ...rest);
    };
    try {
      await assert.rejects(runAction(root, { INPUT_EXTRA_HEADERS: '{"x-mock":"402"}', INPUT_OUTPUT_DIR: 'a' }), /insufficient funds/);
      await assert.rejects(runAction(root, { INPUT_EXTRA_HEADERS: '{"x-mock":"413"}', INPUT_OUTPUT_DIR: 'b' }), /too large/);
      await assert.rejects(
        withActionEnv(
          {
            INPUT_AUDIO: 'audio/*.wav',
            INPUT_BASE_URL: 'http://127.0.0.1:9/v1',
            INPUT_API_KEY: 'your-key',
            GITHUB_WORKSPACE: root,
            GITHUB_OUTPUT: path.join(root, 'out', 'output.txt'),
            INPUT_OUTPUT_DIR: 'c',
          },
          () => action.run({ useFfprobe: false }),
        ),
        /network error/,
      );
    } finally {
      process.stdout.write = originalWrite;
    }
    assert.doesNotMatch(messages.join(''), /your-key/);
  } finally {
    cleanup(root);
  }
});

test('output file protocol: single-line and multi-line entries', () => {
  const root = makeTempDir('out');
  try {
    const file = path.join(root, 'output.txt');
    action.appendEntry(file, 'a', 'one');
    action.appendEntry(file, 'text', 'line one\nline two\nwhisper_1');
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(content.split('\n')[0], 'a=one');
    const m = /^text<<(.+)\n([\s\S]+)\n\1$/m.exec(content);
    assert.ok(m);
    assert.equal(m[2], 'line one\nline two\nwhisper_1');
  } finally {
    cleanup(root);
  }
});
