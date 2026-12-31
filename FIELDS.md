# What this script depends on

`frames-to-vision.mjs` runs one Actor, [Video Frame Extractor](https://apify.com/aemon/video-frame-extractor) (`aemon/video-frame-extractor`). These are the names it relies on. If the Actor renames one, this list says what to change. The test `FIELDS.md lists every Actor input field ...` fails when the script sends or reads a field that is not listed here.

Checked against the Actor's input schema and dataset schema on 31 December 2026.

## Actor input fields

The script passes these on from `frames.config.json` when they are set, after checking them against the same limits as the Actor's input form. Fields that are not set keep the Actor's defaults.

| Field | Type | Limits (as in the Actor's form) | Actor default |
|---|---|---|---|
| `urls` | list of links | 1 to 500 links, each starting with `https://` or `http://` | (required) |
| `mode` | text | `count`, `interval` or `scenes` | `count` |
| `framesPerVideo` | whole number | 1 to 300 | 10 |
| `intervalSec` | number | at least 0.5 | 2 |
| `sceneThreshold` | number | 0.01 to 0.99 | 0.3 |
| `maxFramesPerVideo` | whole number | 1 to 300 | 30 |
| `startSec` | number | at least 0 | none |
| `endSec` | number | at least 0.001, and after `startSec` | none |
| `format` | text | `jpg`, `png` or `webp` | `jpg` |
| `width` | whole number | 16 to 4096 | 720 |
| `maxVideoMinutes` | number | 0.1 to 10 | 3 |

Not sent: `proxyConfiguration`. The Actor's default is used.

## Run options

Options of the Apify run itself, not of the Actor (apify-client, `actor().call()`).

| Option | What the script sends |
|---|---|
| `maxTotalChargeUsd` | `maxCostUsd` from the config: the most the run may cost |
| `log` | `null`: the run's log is not copied into this script's output |

## Output fields

The script reads every row of the run's default dataset. Rows whose `status` is `ok` are frames; every other row is a link that gave no frames.

| Field | Used for |
|---|---|
| `status` | `ok` is a frame; `error` is a link that gave no frames |
| `url` | the video link, to group the frames by video; the link of an error row |
| `platform` | the heading of each video |
| `videoId` | to group the frames by video |
| `title` | the heading of each video |
| `durationSec` | the heading, and the text sent with each frame |
| `frameIndex` | the order of the frames, and the frame's label |
| `timestampSec` | the frame's time: printed, sent with the frame, written to the files |
| `imageKey` | written to `descriptions.json` |
| `imageUrl` | the link sent to the model, and the frame's link in the files |
| `width` | written to `descriptions.json` |
| `height` | written to `descriptions.json` |
| `format` | written to `descriptions.json` |
| `errorCode` | shown for a link that gave no frames |
| `error` | shown for a link that gave no frames |
