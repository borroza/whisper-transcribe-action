'use strict';

// Runs the action the way a GitHub runner does — `node index.js` with the INPUT_*
// variables and the output files — against a local mock of /audio/transcriptions,
// on real WAV files. Exit code 1 on any mismatch. Used by .github/workflows/ci.yml
// so the ffprobe branch is exercised on the runner image itself.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

function makeWav(file, seconds, sampleRate = 8000) {
  const dataSize = seconds * sampleRate * 2;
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
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([header, Buffer.alloc(dataSize)]));
}

function startMock() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      requests.push({ url: req.url, type: req.headers['content-type'] || '', body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: 'hello from the mock' }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, requests, port: server.address().port }));
  });
}

function fail(message) {
  process.stderr.write(`self-test failed: ${message}\n`);
  process.exit(1);
}

(async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'whisper-self-test-'));
  makeWav(path.join(workspace, 'audio', 'short-3s.wav'), 3);
  makeWav(path.join(workspace, 'audio', 'long-7s.wav'), 7, 16000);
  const outputFile = path.join(workspace, 'output.txt');
  const summaryFile = path.join(workspace, 'summary.md');
  fs.writeFileSync(outputFile, '');
  fs.writeFileSync(summaryFile, '');

  const mock = await startMock();
  // Spawned asynchronously: the mock lives in this process, and a synchronous
  // spawn would block the loop that has to answer the child.
  const result = await new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [path.join(__dirname, '..', 'index.js')],
      {
        cwd: workspace,
        env: {
          ...process.env,
          GITHUB_WORKSPACE: workspace,
          GITHUB_OUTPUT: outputFile,
          GITHUB_STEP_SUMMARY: summaryFile,
          INPUT_AUDIO: 'audio/*.wav',
          INPUT_MODEL: 'whisper-large-v3-turbo',
          INPUT_BASE_URL: `http://127.0.0.1:${mock.port}/v1`,
          INPUT_API_KEY: 'test-key-not-a-secret',
          INPUT_RESPONSE_FORMAT: 'json',
          INPUT_OUTPUT_DIR: 'transcripts',
        },
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill(), 60000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
  await new Promise((resolve) => mock.server.close(resolve));
  const log = `${result.stdout}${result.stderr}`;
  process.stdout.write(log);

  if (result.status !== 0) fail(`the action exited with ${result.status}`);
  for (const name of ['short-3s', 'long-7s']) {
    const file = path.join(workspace, 'transcripts', `${name}.json`);
    if (!fs.existsSync(file)) fail(`${file} was not written`);
    if (!/hello from the mock/.test(fs.readFileSync(file, 'utf8'))) fail(`${file} holds no transcript`);
  }
  if (mock.requests.length !== 2 || !mock.requests.every((r) => r.url === '/v1/audio/transcriptions' && /multipart/.test(r.type))) {
    fail('the mock did not receive two multipart requests at /v1/audio/transcriptions');
  }
  if (log.includes('test-key-not-a-secret')) fail('the key was printed');
  // On the runner the durations must come from ffprobe; a fallback means ffprobe is missing there.
  if (!/\(0m 3s, ffprobe\)/.test(log) || !/\(0m 7s, ffprobe\)/.test(log)) {
    fail('the durations did not come from ffprobe');
  }
  const summary = fs.readFileSync(summaryFile, 'utf8');
  if (!/short-3s/.test(summary) || !/long-7s/.test(summary)) fail('the step summary does not list the files');
  const outputs = fs.readFileSync(outputFile, 'utf8');
  for (const name of ['transcript', 'transcripts', 'text']) {
    if (!new RegExp(`^${name}=`, 'm').test(outputs)) fail(`output ${name} is missing`);
  }
  process.stdout.write('self-test passed: 2 files through ffprobe and the mock endpoint\n');
})().catch((error) => fail(error instanceof Error ? error.message : String(error)));
