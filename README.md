# video-frames-vision

Take still frames of a video with the [Video Frame Extractor](https://apify.com/aemon/video-frame-extractor) Actor on Apify, send each frame to a vision model, and get one description per frame with its time in the video. It works with the links the Actor takes: TikTok videos, Instagram Reels and video posts, X posts with a video, public Facebook videos, and direct MP4, MOV and WebM files. YouTube is not supported.

Repository: `aemon-cz/video-frames-vision`

**Who is behind this:** Aemon wrote this script and also builds the Video Frame Extractor Actor that it calls. An Actor is a program that runs on the Apify platform. This one is a paid service, and we earn money when you use it. The vision model is not ours: you use your own account with its provider (Anthropic by default).

Four of the ten frames that the shipped `frames.config.json` takes from the Sintel trailer, with the descriptions that `claude-sonnet-5-6` (effort `low`) wrote for them in a real run on 31 Dec 2026 (Apify run `GhlFbTt54UKvcseZA`). All ten are in [`sample/descriptions.md`](sample/descriptions.md).

| Frame | Time | The model's description |
|---|---|---|
| <img src="sample/frames/frame-1.jpg" width="240" alt="Frame 1 of the Sintel trailer"> | 00:07.8 | An animated character with windblown dark hair, a cloth mask over the lower face and heavy brown clothing stands in a hazy, snow-covered mountain landscape under a gray sky. The figure holds a long staff-like object against the chest and gazes off toward the right. |
| <img src="sample/frames/frame-4.jpg" width="240" alt="Frame 4 of the Sintel trailer"> | 00:23.5 | A computer-animated young woman with short red hair and a pale top is in the foreground, glancing downward, high above a dense town of old wooden buildings lit in warm orange light. Around and below her are rubble, broken planks and pale chunks of debris, suggesting destruction or collapse. |
| <img src="sample/frames/frame-6.jpg" width="240" alt="Frame 6 of the Sintel trailer"> | 00:33.9 | In an orange, cloudy sky, a small horned, winged dragon-like creature with an open mouth is carried in the grasp of a larger dark winged creature. In the left foreground, a hand in a fingerless glove reaches toward them. |
| <img src="sample/frames/frame-7.jpg" width="240" alt="Frame 7 of the Sintel trailer"> | 00:39.2 | A lone figure climbs the slope of a large sand dune in a vast desert, leaving a trail of footprints behind, with more rolling dunes stretching into the distance under a hazy, cloud-streaked sky. |

Sintel trailer © Blender Foundation | [durian.blender.org](https://durian.blender.org/), [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)

## What it does

1. It starts Video Frame Extractor on your Apify account with the links and settings in `frames.config.json`. The shipped config takes 10 evenly spaced frames, as JPG, from the Sintel trailer.
2. The Actor saves each frame as an image in your Apify storage and returns one row per frame, with the frame's time in the video (`timestampSec`) and a link to its image (`imageUrl`).
3. The script sends each frame's link to the vision model, three frames at a time, with a short prompt and the frame's time. The model's service downloads the image from the link itself; the script never downloads the images.
4. It prints one description per frame with its time, and writes two files:
   - `out/descriptions.json`: every frame with its time, image link and description, and the links that gave no frames
   - `out/descriptions.md`: one table per video
5. It exits with code 0 when the Apify run succeeded and every frame got a description, and with 1 in every other case. Links that give no frames (a YouTube link, a private video) are listed, and nothing of them goes to the model.

Output of a real run on 31 Dec 2026 (Apify run `GhlFbTt54UKvcseZA`, `claude-sonnet-5-6` at effort `low`, the shipped `frames.config.json`; exit code 0). The console text is printed again by the script from that run's saved results.

```text
Apify run GhlFbTt54UKvcseZA: SUCCEEDED. Frames: 10. Links that gave no frames: 0.
Status message: Done: 1 video, 10 frames, 0 failed.
Model: claude-sonnet-5-6 (Anthropic). Sending 10 frame(s), 3 at a time.

trailer (direct, 52.2 s)  https://media.w3.org/2010/05/sintel/trailer.mp4
  00:02.6  A dim, hazy view shows a snow-covered mountain ridge with a steep rocky face, where dark rock shows through the snow. No people or animals are clearly visible, and the gray mist or blowing snow gives the scene a cold, desolate look.
  00:07.8  An animated character with windblown dark hair, a cloth mask over the lower face and heavy brown clothing stands in a hazy, snow-covered mountain landscape under a gray sky. The figure holds a long staff-like object against the chest and gazes off toward the right.
  00:13.1  In a dimly lit interior with dark patterned hangings behind him, an animated elderly man with a bushy gray beard, a studded headband, a metal piercing through his nose and a reddish-brown garment is shown with his mouth open, as if speaking. A pointed, stick-like object with metal bands juts into view at the lower left.
  00:18.3  A very dark, narrow alley in an old town is seen from above, lined with weathered buildings with tiled roofs and wooden doors, with debris scattered on the ground. A lone pale figure is moving along the alley, away from the camera.
  00:23.5  A computer-animated young woman with short red hair and a pale top is in the foreground, glancing downward, high above a dense town of old wooden buildings lit in warm orange light. Around and below her are rubble, broken planks and pale chunks of debris, suggesting destruction or collapse.
  00:28.7  A computer-animated scene shows a red-haired character in a white top, seen from behind at the left, reaching one arm out beside a large, long wing that stretches across the foreground. A small winged creature flies in the distance against a hazy orange-brown sky with mountain-like shapes and clouds.
  00:33.9  In an orange, cloudy sky, a small horned, winged dragon-like creature with an open mouth is carried in the grasp of a larger dark winged creature. In the left foreground, a hand in a fingerless glove reaches toward them.
  00:39.2  A lone figure climbs the slope of a large sand dune in a vast desert, leaving a trail of footprints behind, with more rolling dunes stretching into the distance under a hazy, cloud-streaked sky.
  00:44.4  A title card on a plain black background shows the word "SINTEL" in white, spaced capital letters, underlined by a thin brush-like stroke. Above it is a white circular emblem containing a stylized tree with a broad canopy and curling roots.
  00:49.6  The frame shows a black title card with centered white and gray credit text for "Sintel," the Blender Foundation's Durian Open Movie Project. It lists Halina Reijn and Thom Hoffman, supporting organizations, production and Creative Commons license details, and the web address durian.blender.org.

Descriptions: 10 of 10. Model tokens: 5130 in, 870 out.
Written to out/descriptions.json and out/descriptions.md
```

The two files that run wrote are in [`sample/`](sample), with the signatures of the image links cut (`signature=…`).

## Setup

You need Node.js 24 or newer, an Apify account and an account with the model's provider.

```bash
git clone https://github.com/aemon-cz/video-frames-vision.git
cd video-frames-vision
npm ci
cp .env.example .env    # then fill in .env
npm start
```

- **Apify token:** copy it from Apify Console, under **Settings > API & Integrations**, into `APIFY_TOKEN` in `.env`. Apify has a free plan with some credit every month.
- **Anthropic:** sign in once, or put an API key into `ANTHROPIC_API_KEY` in `.env`:

  ```bash
  ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
  ```

The script never prints the token or the key. `.env` is in `.gitignore`; keep it out of your commits.

`npm start` runs `node --env-file-if-exists=.env frames-to-vision.mjs --config frames.config.json --out out`. For other videos, change `urls` in the config, or give links on the command line; they replace `urls`:

```bash
node --env-file=.env frames-to-vision.mjs --url https://example.com/my-video.mp4 --url https://example.com/another.webm
```

## frames.config.json

```json
{
  "_video": "Sintel trailer © Blender Foundation | durian.blender.org, CC BY 3.0 (https://creativecommons.org/licenses/by/3.0/)",
  "urls": ["https://media.w3.org/2010/05/sintel/trailer.mp4"],
  "mode": "count",
  "framesPerVideo": 10,
  "format": "jpg",
  "maxCostUsd": 0.1
}
```

| Key | What it does |
|---|---|
| `urls` | Required. Links to single videos, at most 500. YouTube links and profile links give a free error row. |
| `mode` | `count` (the Actor's default): a fixed number of frames, evenly spaced. `interval`: one frame every few seconds. `scenes`: one frame at each scene change. |
| `framesPerVideo` | For `count`: how many frames, 1 to 300. Default 10. |
| `intervalSec` | For `interval`: seconds between frames, at least 0.5. Default 2. |
| `sceneThreshold` | For `scenes`: how much the picture must change, 0.01 to 0.99. Lower gives more frames. Default 0.3. |
| `maxFramesPerVideo` | The most frames per video, in every mode, 1 to 300. Default 30. |
| `startSec`, `endSec` | Take frames only from this part of the video, in seconds. |
| `format` | `jpg` (default), `png` or `webp`. Claude takes all three. |
| `width` | The most pixels wide, 16 to 4096. Default 720. A frame is never scaled up. |
| `maxVideoMinutes` | Longer videos give a free `TOO_LONG` row. Default 3, at most 10. |
| `maxCostUsd` | Required. The most one Apify run may cost, in US dollars. The Actor takes only as many frames as the rest of this limit pays for, and the run stops cleanly when it is reached. |
| `prompt` | What to ask about each frame. The script adds the frame's time to it. Without it, the script asks for a short plain description. |

The defaults are the Actor's: a key you leave out is not sent. Keys that start with `_` are notes. Any other unknown key is an error, so a typo does not go unnoticed. [FIELDS.md](FIELDS.md) lists every Actor field the script sends and reads.

## The model

The model call is in one small module, [`vision/anthropic.mjs`](vision/anthropic.mjs). It uses the official Anthropic SDK (`@anthropic-ai/sdk`) and the Messages API, and gives the model each image by its URL.

| Variable | What it does |
|---|---|
| `ANTHROPIC_API_KEY` | Your API key. Not needed after `ant auth login`. |
| `ANTHROPIC_MODEL` | The model id. Default `claude-sonnet-5-6`. |
| `ANTHROPIC_EFFORT` | `low` (default), `medium`, `high`, `xhigh` or `max`. `unset` sends none, for a model that does not take it. |

- **Checked before Apify.** Before the Apify run starts, the script looks the model up through Anthropic's Models API, which uses no tokens. A wrong key or a wrong model id stops it there, before anything is started or charged on Apify.
- **Refusals.** The requests turn on the API's server-side fallback (beta `server-side-fallback-2026-07-01`, `fallbacks: "default"`): if the model declines a frame for policy reasons, the API can run the same request on another model within the same call, for the refusal categories that have a recommended fallback model. Some refusals are never retried (on Claude Sonnet 5.6: `general_harms` and `reasoning_extraction`). A frame that is still declined gets no description, and the reason is in the files. `descriptions.json` names the model that answered each frame.
- **Images by URL turned off.** If your Claude Console organization has turned off images by URL, every request fails with `organization_media_urls_disabled` and the script stops after the first one.
- **Another provider.** Write a module with the same `createVisionModel` export (the contract is at the top of `vision/anthropic.mjs`) and point `VISION_MODULE` in `frames-to-vision.mjs` at it. Nothing else changes. If your provider cannot fetch an image by URL, your module can download it from the link first.

## What it costs

- **Apify:** you pay the Actor's price for each video and each frame it delivers, through your own Apify account. The prices are on the [Actor's Store page](https://apify.com/aemon/video-frame-extractor). Links that give no frames are free. `maxCostUsd` caps every run.
- **The model:** your own cost. Each frame is one request to the model's provider, billed to your account there at its prices. The script prints the tokens the API reported, including those of a declined first attempt when a fallback model answered. Fewer frames (`framesPerVideo`, `maxFramesPerVideo`) and narrower frames (`width`) cost less.
- **One measured run:** the run in `sample/` (31 Dec 2026, `claude-sonnet-5-6` at effort `low`) sent 10 frames of 720 × 404 pixels and used 5,130 tokens in and 870 out in total, 513 in and 87 out per frame on average.

## The image links

Each row's `imageUrl` opens its image without an Apify token, for anyone who has the link, until the run's storage is deleted at the end of your Apify plan's data retention. On accounts that restrict storage access, the default for new Apify accounts, a signature in the link does that. This is what lets the model's service fetch the frames. It also means:

- the model's provider gets the links, and so the frames;
- `descriptions.json`, `descriptions.md` and the console output hold the links. Share them only with people who may see the frames.

## Good to know

- **No YouTube, no profile links.** The Actor gives them a free row with `errorCode` `UNSUPPORTED_URL` and downloads nothing; the script lists them and sends nothing to the model. Paste one video per link.
- **Only public videos.** The Actor never logs in. A private or removed video gives a free error row, for example `PRIVATE`, `UNAVAILABLE` or `LOGIN_REQUIRED`.
- **Video length.** At most `maxVideoMinutes` (default 3, at most 10). A longer video gives a free `TOO_LONG` row.
- **Picture size.** Frames are scaled down to `width`, never up. The Actor downloads the best version of the video up to 720p (the smallest one when every version is larger), so a larger `width` adds no detail beyond that. The Sintel trailer gives frames of 720 × 404 pixels.
- **A stopped run.** If the Apify run stops shortly before its timeout, the links it did not start are in the run's key-value store record `REMAINING_URLS`. The script still describes the frames that run delivered.
- **The descriptions are the model's.** They can be wrong. Check them before you rely on them.
- **Your rights.** You must have the right to use the frames of the videos you process, for example as the owner of the video or with the owner's permission.

## Tests

```bash
npm test
```

The tests use stand-ins for Apify and for the model, and the real Anthropic SDK with a stand-in for its network calls. They need no token and no internet, and they cost nothing.

One test gives the script the rows and the model's answers of the real run in `sample/` again, and checks that it writes the same two files and prints `sample/console.txt`. [`test/fixtures/expected/`](test/fixtures/expected) holds what the script prints and writes, with a stand-in model whose descriptions are placeholders, for the rows in [`test/fixtures/sintel-rows.json`](test/fixtures/sintel-rows.json): six frames and a YouTube link that gives no frames.

## Credits

The example video is the Sintel trailer, © Blender Foundation | [durian.blender.org](https://durian.blender.org/), [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). This repository holds four still frames taken from it by Video Frame Extractor (JPG, 720 × 404 pixels) in `sample/frames/`, the model's descriptions of ten frames in `sample/`, and the times and sizes of six frames in `test/fixtures/`.

## License

MIT, see [LICENSE](LICENSE).
