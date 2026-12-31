'use strict';

// A GitHub Action that transcribes audio through any OpenAI-compatible
// /v1/audio/transcriptions endpoint. Plain Node 20: no npm dependencies.
//
// Inputs come from the INPUT_* environment variables, outputs are appended to
// the files named by GITHUB_OUTPUT and GITHUB_STEP_SUMMARY (documented GitHub
// behaviour), so @actions/core is not needed.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEFAULT_BASE_URL = 'https://nexroute.run/v1';
const DEFAULT_MODEL = 'whisper-large-v3-turbo';
const MIN_BILLED_SECONDS = 6;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_GLOB_DEPTH = 32;

// USD per minute of audio, for the cost estimate.
const PRICE_PER_MINUTE = Object.freeze({
  'whisper-large-v3-turbo': 0.000079,
  whisper: 0.00018,
});

// Used when the duration cannot be read: 128 kbit/s, a common rate of
// compressed speech audio.
const ASSUMED_BYTES_PER_SECOND = 16000;

const RESPONSE_EXTENSIONS = Object.freeze({
  json: 'json',
  verbose_json: 'json',
  text: 'txt',
  srt: 'srt',
  vtt: 'vtt',
});

function input(name, fallback = '') {
  const value = process.env[`INPUT_${name.replace(/-/g, '_').toUpperCase()}`];
  return value === undefined || value === '' ? fallback : value.trim();
}

function maskSecret(text, secret) {
  if (!secret || typeof text !== 'string') return text;
  return text.split(secret).join('[redacted]');
}

// Appends one entry to a GitHub toolkit file (GITHUB_OUTPUT, GITHUB_ENV).
function appendEntry(filePath, name, value) {
  const text = String(value);
  const line = `${name}=${text}`;
  if (!text.includes('\n') && !text.includes('\r')) {
    fs.appendFileSync(filePath, line + '\n');
    return;
  }
  // Multi-line values use the heredoc form with a delimiter that does not
  // occur inside the value.
  const base = `whisper_${Date.now()}`;
  let delimiter = base;
  let counter = 0;
  while (text.includes(delimiter)) delimiter = `${base}_${++counter}`;
  fs.appendFileSync(filePath, `${name}<<${delimiter}\n${text}\n${delimiter}\n`);
}

function fail(message) {
  process.stdout.write(`::error::${String(message).replace(/\r?\n/g, ' ')}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) fs.appendFileSync(summary, `:x: ${message}\n`);
  const err = new Error(message);
  err.failed = true;
  throw err;
}

// --- Glob -------------------------------------------------------------------

function segmentToRegExp(segment) {
  let source = '';
  for (const ch of segment) {
    if (ch === '*') source += '[^/]*';
    else if (ch === '?') source += '[^/]';
    else source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, process.platform === 'win32' ? 'i' : '');
}

function validatePattern(pattern) {
  if (typeof pattern !== 'string' || pattern.trim() === '') {
    throw new Error('audio input is empty');
  }
  const normalized = pattern.trim().replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.startsWith('~')) {
    throw new Error(`absolute paths are not allowed in audio ("${pattern}"); use a path relative to the repository root`);
  }
  if (normalized.split('/').includes('..')) {
    throw new Error(`".." is not allowed in audio ("${pattern}")`);
  }
  return normalized;
}

function walk(root, segments, out, depth) {
  if (depth > MAX_GLOB_DEPTH) return;
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const [head, ...rest] = segments;
  const isLast = rest.length === 0;
  if (head === '**') {
    // '**/' may match zero directories: continue with the rest in place.
    if (!isLast) walk(root, rest, out, depth + 1);
    for (const entry of entries) {
      const full = path.join(root, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(full, segments, out, depth + 1);
      else if (isLast && entry.isFile()) out.push(full);
    }
    return;
  }
  const re = segmentToRegExp(head);
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (isLast ? entry.isFile() || entry.isSymbolicLink() : entry.isDirectory() && !entry.isSymbolicLink()) {
      if (re.test(entry.name)) {
        if (isLast) out.push(full);
        else walk(full, rest, out, depth + 1);
      }
    }
  }
}

// Resolves `audio` (a plain path or a glob with *, ? and **) to a sorted list
// of files under `rootDir`. Only '*' and '**' are supported; no shell runs.
function resolveAudioFiles(pattern, rootDir) {
  const normalized = validatePattern(pattern);
  const root = path.resolve(rootDir);
  if (!/[*?]/.test(normalized)) {
    const full = path.resolve(root, normalized);
    const relative = path.relative(root, full);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`audio path leaves the repository root ("${pattern}")`);
    }
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      throw new Error(`audio file not found: ${normalized}`);
    }
    return [full];
  }
  const out = [];
  walk(root, normalized.split('/'), out, 0);
  return out;
}

// --- Cost estimate ----------------------------------------------------------

function readWavDurationSeconds(buffer, file) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let offset = 12;
  let byteRate = 0;
  let dataSize = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'fmt ' && size >= 16) byteRate = buffer.readUInt32LE(offset + 16);
    if (id === 'data') {
      // The chunk usually runs past the bytes read: trust its declared size,
      // capped by the real file size.
      dataSize = Math.min(size, fs.statSync(file).size - offset - 8);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (dataSize === null || dataSize <= 0) return null;
  return dataSize / byteRate;
}

// `probeCommand` is the ffprobe invocation without the file argument; a test puts a
// script of its own there.
const FFPROBE_COMMAND = ['ffprobe'];

function readDurationWithFfprobe(file, probeCommand = FFPROBE_COMMAND) {
  try {
    const [binary, ...flags] = probeCommand;
    const out = execFileSync(
      binary,
      [...flags, '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000 },
    ).trim();
    const value = Number.parseFloat(out.split(/[,\s]/)[0]);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

// Returns { seconds, source } where source is 'ffprobe', 'wav header' or
// 'size estimate'.
function estimateDurationSeconds(file, { useFfprobe = true, probeCommand } = {}) {
  if (useFfprobe) {
    const probed = readDurationWithFfprobe(file, probeCommand || FFPROBE_COMMAND);
    if (probed !== null) return { seconds: probed, source: 'ffprobe' };
  }
  const fd = fs.openSync(file, 'r');
  try {
    const header = Buffer.alloc(512 * 1024);
    const length = fs.readSync(fd, header, 0, header.length, 0);
    const fromWav = readWavDurationSeconds(header.subarray(0, length), file);
    if (fromWav !== null) return { seconds: fromWav, source: 'wav header' };
  } finally {
    fs.closeSync(fd);
  }
  return { seconds: fs.statSync(file).size / ASSUMED_BYTES_PER_SECOND, source: 'size estimate' };
}

function billedSeconds(durationSeconds) {
  return Math.max(MIN_BILLED_SECONDS, Math.ceil(durationSeconds));
}

function estimateCostUsd(model, durationSeconds) {
  const price = PRICE_PER_MINUTE[model];
  if (price === undefined) return null;
  return (billedSeconds(durationSeconds) / 60) * price;
}

function formatDuration(seconds) {
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}h ${m}m ${s}s` : `${m}m ${s}s`;
}

// --- HTTP -------------------------------------------------------------------

function buildMultipartBody(fields, fileName, fileBuffer, boundary) {
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
          `${value}\r\n`,
        'utf8',
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n',
      'utf8',
    ),
    fileBuffer,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  );
  return Buffer.concat(parts);
}

function parseExtraHeaders(raw) {
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('extra-headers is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('extra-headers must be a JSON object');
  }
  const headers = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw new Error(`extra-headers: header "${name}" must be a string`);
    }
    headers[name] = String(value);
  }
  return headers;
}

function cleanBaseUrl(baseUrl) {
  return baseUrl.replace(/\/+$/, '');
}

function describeStatus(status, bodyText) {
  const snippet = bodyText.replace(/\s+/g, ' ').trim().slice(0, 300);
  if (status === 402 || /insufficient/i.test(snippet)) {
    return `HTTP 402: the account has insufficient funds for this request. Top up the account or use another key. ${snippet}`;
  }
  if (status === 401 || status === 403) {
    return `HTTP ${status}: the key was rejected. Check the api-key input and the base-url. ${snippet}`;
  }
  if (status === 413) {
    return `HTTP 413: the file is too large for the endpoint. ${snippet}`;
  }
  return `HTTP ${status}: ${snippet}`;
}

function retryAfterSeconds(response) {
  const header = response.headers.get('retry-after');
  if (header === null) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, Math.min(seconds, 120));
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, Math.min((date - Date.now()) / 1000, 120));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function transcribeFile({
  baseUrl,
  apiKey,
  file,
  model,
  language,
  prompt,
  responseFormat,
  temperature,
  extraHeaders,
  fetchImpl = fetch,
}) {
  const url = `${cleanBaseUrl(baseUrl)}/audio/transcriptions`;
  const boundary = `whisper${crypto.randomUUID().replace(/-/g, '')}`;
  const body = buildMultipartBody(
    { model, language, prompt, response_format: responseFormat, temperature },
    path.basename(file),
    fs.readFileSync(file),
    boundary,
  );
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': `multipart/form-data; boundary=${boundary}`,
    ...extraHeaders,
  };

  let attempt = 0;
  for (;;) {
    let response;
    try {
      response = await fetchImpl(url, { method: 'POST', headers, body });
    } catch (error) {
      throw new Error(
        `network error while calling ${url}: ${maskSecret(error.message, apiKey)}`,
      );
    }
    const text = maskSecret(await response.text(), apiKey);

    if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      attempt += 1;
      const wait = retryAfterSeconds(response);
      const seconds = wait === null ? 2 ** attempt : wait;
      process.stdout.write(
        `Rate limited (429), retry ${attempt}/${MAX_RATE_LIMIT_RETRIES} in ${seconds}s.\n`,
      );
      await sleep(seconds * 1000);
      continue;
    }
    if (!response.ok) throw new Error(describeStatus(response.status, text));

    let kind = RESPONSE_EXTENSIONS[responseFormat] || 'json';
    if (kind === 'json') {
      try {
        JSON.parse(text);
      } catch {
        kind = 'txt';
      }
    }
    return { body: text, extension: kind };
  }
}

// --- Output -----------------------------------------------------------------

function transcriptText(body, extension) {
  if (extension !== 'json') return body.trim();
  try {
    const parsed = JSON.parse(body);
    return typeof parsed.text === 'string' ? parsed.text.trim() : body;
  } catch {
    return body.trim();
  }
}

function uniquePath(dir, baseName, extension, used) {
  const stem = path.basename(baseName, path.extname(baseName)).replace(/[^A-Za-z0-9._-]+/g, '_') || 'transcript';
  let candidate = path.join(dir, `${stem}.${extension}`);
  let counter = 1;
  while (used.has(candidate) || fs.existsSync(candidate)) {
    candidate = path.join(dir, `${stem}_${++counter}.${extension}`);
  }
  used.add(candidate);
  return candidate;
}

function renderSummary(rows, totalDuration, totalCost) {
  const esc = (v) => String(v).replace(/\|/g, '\\|');
  const cost = (v) => (v === null ? 'n/a' : `$${v.toFixed(6)}`);
  const lines = [
    '### Whisper transcripts',
    '',
    `| File | Duration | Billed | Est. cost | Source | Transcript |`,
    `| --- | --- | --- | --- | --- | --- |`,
  ];
  for (const row of rows) {
    lines.push(
      `| ${esc(row.name)} | ${formatDuration(row.seconds)} | ${row.billed} s | ` +
        `${cost(row.cost)} | ${esc(row.source)} | ${esc(row.output)} |`,
    );
  }
  const known = rows.filter((r) => r.cost !== null);
  const total = known.length === rows.length ? cost(totalCost) : cost(totalCost) + ' (known models only)';
  lines.push(
    '',
    `${rows.length} file(s), ${formatDuration(totalDuration)} of audio, estimated cost ${total}.`,
    'Costs are estimates from the audio duration; the endpoint bills per second with a ' +
      `${MIN_BILLED_SECONDS}-second minimum per request.`,
  );
  return lines.join('\n') + '\n';
}

// --- Main -------------------------------------------------------------------

async function run({ fetchImpl = fetch, useFfprobe = true } = {}) {
  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const audioInput = input('audio');
  const model = input('model', DEFAULT_MODEL);
  const baseUrl = input('base-url', DEFAULT_BASE_URL) || DEFAULT_BASE_URL;
  const apiKey = input('api-key');
  const responseFormat = input('response-format', 'json');
  const outputDirName = input('output-dir', 'transcripts');
  const language = input('language');
  const prompt = input('prompt');
  const temperature = input('temperature');
  const extraHeaders = parseExtraHeaders(input('extra-headers'));

  if (!apiKey) fail('api-key input is required; pass it from secrets');
  if (temperature !== '' && !(Number(temperature) >= 0 && Number(temperature) <= 1)) {
    fail('temperature must be a number from 0 to 1');
  }
  if (!(responseFormat in RESPONSE_EXTENSIONS)) {
    fail(`response-format must be one of: ${Object.keys(RESPONSE_EXTENSIONS).join(', ')}`);
  }
  if (audioInput.includes('\n')) fail('audio takes one path or one glob; run the action once per pattern');

  let files;
  try {
    files = resolveAudioFiles(audioInput, workspace);
  } catch (error) {
    return fail(error.message);
  }
  if (files.length === 0) fail(`no audio files match "${audioInput}"`);

  const outputDir = path.resolve(workspace, outputDirName);
  fs.mkdirSync(outputDir, { recursive: true });

  const rows = [];
  const transcripts = {};
  const used = new Set();
  for (const file of files) {
    const name = path.relative(workspace, file).split(path.sep).join('/');
    const duration = estimateDurationSeconds(file, { useFfprobe });
    process.stdout.write(`Transcribing ${name} (${formatDuration(duration.seconds)}, ${duration.source})\n`);
    let result;
    try {
      result = await transcribeFile({
        baseUrl,
        apiKey,
        file,
        model,
        language,
        prompt,
        responseFormat,
        temperature,
        extraHeaders,
        fetchImpl,
      });
    } catch (error) {
      return fail(`${name}: ${maskSecret(error.message, apiKey)}`);
    }
    const output = uniquePath(outputDir, name, result.extension, used);
    fs.writeFileSync(output, result.body.endsWith('\n') ? result.body : result.body + '\n');
    transcripts[name] = output;
    rows.push({
      name,
      seconds: duration.seconds,
      billed: billedSeconds(duration.seconds),
      cost: estimateCostUsd(model, duration.seconds),
      source: duration.source,
      output: path.relative(workspace, output).split(path.sep).join('/'),
    });
  }

  const first = rows[0];
  const totalDuration = rows.reduce((sum, r) => sum + r.seconds, 0);
  const totalCost = rows.reduce((sum, r) => sum + (r.cost || 0), 0);
  if (process.env.GITHUB_OUTPUT) {
    appendEntry(process.env.GITHUB_OUTPUT, 'transcript', transcripts[first.name]);
    appendEntry(process.env.GITHUB_OUTPUT, 'transcripts', JSON.stringify(transcripts));
    appendEntry(process.env.GITHUB_OUTPUT, 'text', transcriptText(fs.readFileSync(transcripts[first.name], 'utf8'), path.extname(transcripts[first.name]).slice(1)));
  }
  const summary = renderSummary(rows, totalDuration, totalCost);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
  process.stdout.write(
    `Done: ${rows.length} file(s), ${formatDuration(totalDuration)}, estimated cost $${totalCost.toFixed(6)}.\n`,
  );
  return { transcripts, rows };
}

async function main() {
  try {
    await run();
  } catch (error) {
    if (!error.failed) {
      process.stdout.write(`::error::${String(error.message).replace(/\r?\n/g, ' ')}\n`);
    }
    process.exitCode = 1;
  }
}

module.exports = {
  resolveAudioFiles,
  validatePattern,
  estimateDurationSeconds,
  readDurationWithFfprobe,
  readWavDurationSeconds,
  billedSeconds,
  estimateCostUsd,
  buildMultipartBody,
  parseExtraHeaders,
  parseRetryAfter: retryAfterSeconds,
  describeStatus,
  transcriptText,
  uniquePath,
  appendEntry,
  renderSummary,
  transcribeFile,
  run,
  PRICE_PER_MINUTE,
  MIN_BILLED_SECONDS,
  ASSUMED_BYTES_PER_SECOND,
};

if (require.main === module) main();
