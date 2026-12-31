Disclosure: Maintained by NexRoute (https://nexroute.run). Works with any OpenAI-compatible endpoint.

# Whisper Transcribe Action

A GitHub Action that transcribes audio files through any OpenAI-compatible
`/v1/audio/transcriptions` endpoint. Give it a file or a glob, a key and a
model; it writes one transcript per input, prints an estimated cost and
exposes the results as step outputs.

- No dependencies and no build step: plain JavaScript on the runner's Node 20.
- Works out of the box with NexRoute or with any other provider that speaks the
  same API shape.
- Handles rate limits (`429` with `Retry-After`), explains payment and size
  errors, and never prints the key.

## Quick start

```yaml
name: Transcribe
on: [push]

permissions:
  contents: read

jobs:
  transcribe:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - id: tr
        uses: borroza/whisper-transcribe-action@v1
        with:
          audio: 'audio/*.mp3'
          model: whisper-large-v3-turbo
          api-key: ${{ secrets.NEXROUTE_API_KEY }}

      - uses: actions/upload-artifact@v4
        with:
          name: transcripts
          path: transcripts
```

The secret `NEXROUTE_API_KEY` holds the NexRoute key. The default base URL is
`https://nexroute.run/v1`, so nothing else is needed.

**Never paste a key into a workflow file**: keep it in a repository secret and
pass it with `${{ secrets.* }}`.

## Use another provider

Any endpoint that implements `POST /audio/transcriptions` works. Set the base
URL once in `env` and point the action at it:

```yaml
      - uses: borroza/whisper-transcribe-action@v1
        env:
          OPENAI_BASE_URL: https://example.com/v1
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
        with:
          audio: 'recordings/**/*.wav'
          base-url: ${{ env.OPENAI_BASE_URL }}
          model: whisper-1
          api-key: ${{ env.OPENAI_API_KEY }}
```

The base URL is everything before `/audio/transcriptions`. The cost estimate is
printed only for the two NexRoute models; for other model ids the cost column
shows `n/a`.

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `audio` | yes | — | Audio file path or glob, relative to the repository root: `audio/*.mp3`, `recordings/**/*.wav`. `*`, `?` and `**` are supported; `..`, absolute paths and shell syntax are refused. |
| `model` | no | `whisper-large-v3-turbo` | Transcription model id. |
| `base-url` | no | `https://nexroute.run/v1` | OpenAI-compatible base URL. |
| `api-key` | yes | — | API key. Pass it from secrets. |
| `language` | no | — | ISO-639-1 language of the audio, for example `en`. When empty the endpoint detects it. |
| `prompt` | no | — | Context prompt that guides the style of the transcription. |
| `response-format` | no | `json` | `json`, `verbose_json`, `text`, `srt` or `vtt`. |
| `temperature` | no | — | Sampling temperature, from 0 to 1. |
| `output-dir` | no | `transcripts` | Directory for the transcript files, relative to the repository root. |
| `extra-headers` | no | — | JSON object with extra request headers, for example `{"x-tag": "ci"}`. |

## Outputs

| Output | Description |
| --- | --- |
| `transcript` | Path of the first transcript file. |
| `transcripts` | JSON map of input file to transcript path. |
| `text` | Text of the first transcript (the `text` field for JSON formats, the whole body otherwise). |

```yaml
      - run: echo "${{ steps.tr.text }}"
```

Each input gets one file named after it in `output-dir`: `.json` for `json`
and `verbose_json`, `.txt`, `.srt` or `.vtt` for the plain formats. A name
collision gets a numeric suffix (`clip_2.json`). The step summary shows a
table with the files, their duration, the billed seconds and the estimated
cost.

## Formats and timestamps (NexRoute)

`response-format` is passed to the endpoint as it is. On NexRoute,
`/v1/audio/transcriptions` accepts `json`, `verbose_json`, `text`, `srt` and
`vtt`, and the subtitles are built from real timestamps, not from a plain text
guess:

| Format | What you get |
| --- | --- |
| `json` | `{"text": "..."}` only. |
| `text` | The transcript as plain text. |
| `verbose_json` | `text` plus `segments` and/or `words`, by model (see the table below). |
| `srt` | Subtitles with `HH:MM:SS,MMM` marks, one cue per segment or per timed word. |
| `vtt` | A `WEBVTT` header and `HH:MM:SS.mmm` marks. |

Which timestamps `verbose_json` carries depends on the model:

| Model | `segments` | `words` |
| --- | --- | --- |
| `whisper-large-v3-turbo` | Yes, with the language and the duration. | No: the field stays empty. |
| `whisper`, `nova-3` | No. | Yes, when asked for; the duration is the end of the last word. |

`srt` and `vtt` need timestamps: with `whisper` and `nova-3` ask for the words.
The action sends no `timestamp_granularities[]` field, so for word-level
timings with these two models call the endpoint directly and pass
`timestamp_granularities[]=word`:

```bash
curl https://nexroute.run/v1/audio/transcriptions   -H "Authorization: Bearer $NEXROUTE_API_KEY"   -F file=@sample.mp3   -F model=whisper   -F response_format=verbose_json   -F "timestamp_granularities[]=word"
```

With `whisper-large-v3-turbo` no extra field is needed: its `verbose_json`,
`srt` and `vtt` are cut by segments.

## Billing notes (NexRoute)

- Audio is billed **per second** with a **6-second minimum per request**.
- `whisper-large-v3-turbo`: $0.000079 per minute of audio, about **$0.0047 per
  hour**.
- `whisper`: $0.00018 per minute of audio, about **$0.0108 per hour**.
- The action prints an **estimate** per file. It reads the duration with
  `ffprobe` when the runner has it, else from the WAV header, else from the byte
  size assuming 128 kbit/s; the last one is marked "size estimate" in the
  table. The invoice is the endpoint's. `ubuntu-latest` ships no `ffprobe`: add
  `sudo apt-get install -y --no-install-recommends ffmpeg` before the action to
  get exact durations; without it, WAV files are still measured from the header.
- **The free tier does not cover transcription.** NexRoute has a permanent
  free tier, but only for chat and embeddings: `granite-4.0-h-micro` and
  `bge-base-en-v1.5`, 100,000 tokens and 200 requests a day, by e-mail sign-up
  alone. Transcription models are paid from the balance.
- Linking a Telegram account is optional and gives a **one-time $0.30 credit**,
  which covers about **63 hours** of `whisper-large-v3-turbo`. So the first
  hours can be free in practice, through that credit and not through the tier.
- Sign-up is by e-mail: no phone, no KYC, no card. Top-up starts from $2 in USDT.

## Limitations

- The maximum file size follows the endpoint; on NexRoute it is **25 MB** per
  request. A larger file gets a `413`, which the action reports as an error.
- One pattern per run. To transcribe several directories, call the action once
  per directory.
- Files are uploaded sequentially; very large collections take as long as the
  endpoint needs for each file.
- The `text` output holds the first transcript only; read the files for the rest.

## How it works without `@actions/core`

The action has no npm packages. It reads the inputs from the `INPUT_*`
environment variables GitHub sets (booleans arrive as the strings `'true'` and
`'false'`), and it writes the outputs by appending `name=value` lines to the
files named by `GITHUB_OUTPUT` and `GITHUB_STEP_SUMMARY` (a multi-line value
uses the `name<<DELIMITER` form). Errors go out as `::error::` workflow
commands. The `node:test` suite covers the file protocol.

## Development and testing

```bash
node --check index.js
node --test test/index.test.js
```

`node ci/self-test.js` runs the action the way a runner does (needs `ffprobe` on
the `PATH`; see CI).

The suite starts a local HTTP mock of `/audio/transcriptions` (success in
`json`, `text` and `srt`, `429` with `Retry-After` then success, `402`, `413`),
checks the glob resolver, the multipart body, the cost estimate maths and the
output files on a generated WAV. It never calls a live endpoint, so no key is
needed. CI runs the same commands on Node 20 and 22, then `node ci/self-test.js` on `ubuntu-latest`:
the action as a runner starts it, on real WAV files, with the duration read by `ffprobe`,
against a local mock of the endpoint. A third job makes one real call to NexRoute only when the
repository secret `NEXROUTE_API_KEY` is set; otherwise it is skipped.

## License

[MIT](LICENSE)
