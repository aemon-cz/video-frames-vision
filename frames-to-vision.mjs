#!/usr/bin/env node
// frames-to-vision.mjs
//
// Takes still frames of the videos named in frames.config.json with the Video Frame Extractor Actor on Apify
// (aemon/video-frame-extractor), sends each frame's image link to a vision model, and prints one description per frame
// with its time in the video. It also writes:
//   <out>/descriptions.json   every frame with its time, image link and description, and the links that gave no frames
//   <out>/descriptions.md     the same, as one table per video
//
// Usage:   node frames-to-vision.mjs [--config frames.config.json] [--out out] [--url LINK ...]
// Needs:   APIFY_TOKEN (your Apify API token) and the model's credentials (vision/anthropic.mjs: ANTHROPIC_API_KEY).
// Exit:    0 when the Apify run succeeded and every frame got a description; 1 in every other case.
//
// The model call lives in one small module, VISION_MODULE. To use another provider, write a module with the same
// createVisionModel export (see vision/anthropic.mjs) and point VISION_MODULE at it. Nothing else changes.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const ACTOR_ID = 'aemon/video-frame-extractor';
export const VISION_MODULE = './vision/anthropic.mjs';
export const MODEL_CONCURRENCY = 3; // model requests at a time
export const DEFAULT_PROMPT = 'Describe what this video frame shows in one or two plain sentences: the place, who or what is in it, '
    + 'and what is happening. Describe only what is visible in the frame.';
const PAGE_SIZE = 1000;

/**
 * The Actor's input fields that this script passes on, with the limits of the Actor's input schema
 * (the internal check compares them with .actor/input_schema.json). Anything else in the config is an error.
 */
export const INPUT_FIELDS = {
    urls: { type: 'array', maxItems: 500 },
    mode: { type: 'string', enum: ['count', 'interval', 'scenes'] },
    framesPerVideo: { type: 'integer', minimum: 1, maximum: 300 },
    intervalSec: { type: 'number', minimum: 0.5 },
    sceneThreshold: { type: 'number', minimum: 0.01, maximum: 0.99 },
    maxFramesPerVideo: { type: 'integer', minimum: 1, maximum: 300 },
    startSec: { type: 'number', minimum: 0 },
    endSec: { type: 'number', minimum: 0.001 },
    format: { type: 'string', enum: ['jpg', 'png', 'webp'] },
    width: { type: 'integer', minimum: 16, maximum: 4096 },
    maxVideoMinutes: { type: 'number', minimum: 0.1, maximum: 10 },
};
/** Keys of the config that are for this script, not for the Actor. */
export const SCRIPT_KEYS = ['maxCostUsd', 'prompt'];
/** The dataset fields this script reads from the Actor's rows. */
export const ROW_FIELDS = [
    'status', 'url', 'platform', 'videoId', 'title', 'durationSec', 'frameIndex', 'timestampSec',
    'imageKey', 'imageUrl', 'width', 'height', 'format', 'errorCode', 'error',
];

export const USAGE = [
    'Usage: node frames-to-vision.mjs [--config frames.config.json] [--out out] [--url LINK ...]',
    '  --url LINK   a video link; repeat it for more links. Replaces "urls" of the config.',
    'Environment: APIFY_TOKEN, and ANTHROPIC_API_KEY for the model (see .env.example).',
    'Output: one line per frame, and <out>/descriptions.json and <out>/descriptions.md',
].join('\n');

export class ConfigError extends Error {}

function checkValue(name, value) {
    const rule = INPUT_FIELDS[name];
    if (rule.type === 'string') {
        if (!rule.enum.includes(value)) throw new ConfigError(`"${name}" must be one of ${rule.enum.join(', ')}`);
        return value;
    }
    const isNumber = typeof value === 'number' && Number.isFinite(value);
    if (!isNumber || (rule.type === 'integer' && !Number.isInteger(value))) {
        throw new ConfigError(`"${name}" must be ${rule.type === 'integer' ? 'a whole number' : 'a number'}`);
    }
    if ((rule.minimum !== undefined && value < rule.minimum) || (rule.maximum !== undefined && value > rule.maximum)) {
        const range = rule.maximum === undefined ? `at least ${rule.minimum}` : `from ${rule.minimum} to ${rule.maximum}`;
        throw new ConfigError(`"${name}" must be ${range}`);
    }
    return value;
}

/**
 * Checks the config object and returns the Actor input, the run options and the prompt.
 * `urls`, when given, replaces the config's list (the --url arguments).
 * Keys that start with "_" are notes and are ignored. Any other unknown key is an error, so a typo is not silently dropped.
 */
export function loadConfig(raw, { urls: urlsOverride } = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError('The config must be a JSON object');
    const known = [...Object.keys(INPUT_FIELDS), ...SCRIPT_KEYS];
    for (const key of Object.keys(raw)) {
        if (!key.startsWith('_') && !known.includes(key)) throw new ConfigError(`Unknown key "${key}" in the config. Known keys: ${known.join(', ')}`);
    }

    const list = urlsOverride?.length ? urlsOverride : raw.urls;
    if (!Array.isArray(list) || list.some((u) => typeof u !== 'string')) throw new ConfigError('"urls" must be a list of video links');
    const urls = list.map((u) => u.trim()).filter(Boolean);
    if (urls.length === 0) throw new ConfigError('"urls" must hold at least one video link');
    if (urls.length > INPUT_FIELDS.urls.maxItems) {
        throw new ConfigError(`"urls" has ${urls.length} links; the Actor takes at most ${INPUT_FIELDS.urls.maxItems} in one run`);
    }
    const bad = urls.find((u) => !/^https?:\/\/.+/.test(u));
    if (bad) throw new ConfigError(`"${bad}" is not a link: video links start with https:// or http://`);

    const input = { urls };
    for (const name of Object.keys(INPUT_FIELDS)) {
        if (name === 'urls' || raw[name] === undefined) continue;
        input[name] = checkValue(name, raw[name]);
    }
    if (input.startSec !== undefined && input.endSec !== undefined && input.endSec <= input.startSec) {
        throw new ConfigError(`"endSec" (${input.endSec}) must be after "startSec" (${input.startSec})`);
    }

    if (typeof raw.maxCostUsd !== 'number' || !Number.isFinite(raw.maxCostUsd) || raw.maxCostUsd <= 0) {
        throw new ConfigError('"maxCostUsd" must be a number above 0: the most one Apify run may cost, in US dollars');
    }
    let prompt = DEFAULT_PROMPT;
    if (raw.prompt !== undefined) {
        if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) throw new ConfigError('"prompt" must be a text that is not empty');
        prompt = raw.prompt.trim();
    }
    return { input, runOptions: { maxTotalChargeUsd: raw.maxCostUsd, log: null }, prompt };
}

export function parseArgs(argv) {
    const opts = { config: 'frames.config.json', out: 'out', urls: [], help: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            opts.help = true;
            continue;
        }
        if (!['--config', '--out', '--url'].includes(arg)) throw new ConfigError(`Unknown argument: ${arg}`);
        const value = argv[++i];
        if (value === undefined || value.startsWith('--')) throw new ConfigError(`Missing value for ${arg}`);
        if (arg === '--url') opts.urls.push(value);
        else opts[arg.slice(2)] = value;
    }
    return opts;
}

/** Reads every row of a dataset, page by page. */
export async function readAllItems(client, datasetId) {
    const rows = [];
    for (let offset = 0; ;) {
        const { items } = await client.dataset(datasetId).listItems({ offset, limit: PAGE_SIZE });
        rows.push(...items);
        if (items.length < PAGE_SIZE) break;
        offset += items.length;
    }
    return rows;
}

/** Frames ("ok" rows) grouped by video in the order the videos first appear, each video's frames in time order. */
export function splitRows(rows) {
    const frames = [];
    const problems = [];
    for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        (row.status === 'ok' ? frames : problems).push(row);
    }
    const videoOrder = new Map();
    for (const f of frames) {
        const key = videoKey(f);
        if (!videoOrder.has(key)) videoOrder.set(key, videoOrder.size);
    }
    const index = (f) => (Number.isInteger(f.frameIndex) ? f.frameIndex : Number.MAX_SAFE_INTEGER);
    const sorted = frames
        .map((row, i) => ({ row, i }))
        .sort((a, b) => videoOrder.get(videoKey(a.row)) - videoOrder.get(videoKey(b.row)) || index(a.row) - index(b.row) || a.i - b.i)
        .map((x) => x.row);
    return { frames: sorted, problems };
}

const videoKey = (row) => `${row.url ?? ''}\n${row.videoId ?? ''}`;

/** 14.833 -> "00:14.8" (minutes and seconds, to a tenth). */
export function clock(sec) {
    if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '--:--.-';
    const tenths = Math.round(sec * 10);
    const minutes = Math.floor(tenths / 600);
    const secs = (tenths % 600) / 10;
    return `${String(minutes).padStart(2, '0')}:${secs.toFixed(1).padStart(4, '0')}`;
}

const seconds = (v) => (typeof v === 'number' && Number.isFinite(v) ? `${Math.round(v * 10) / 10} s` : 'unknown length');

/** The text that goes to the model with one frame: the prompt and where the frame is in the video. */
export function frameText(prompt, frame) {
    const where = typeof frame.timestampSec === 'number'
        ? `This frame is at ${clock(frame.timestampSec)} (${frame.timestampSec} s) of a video of ${seconds(frame.durationSec)}.`
        : 'The time of this frame in the video is not known.';
    return `${prompt}\n\n${where}`;
}

/** Only plain https links are sent to the model or written as links. */
export const safeLink = (url) => (typeof url === 'string' && /^https:\/\/[^\s<>()"'`]+$/.test(url) ? url : null);
/** One line for the log: no line breaks or control characters. */
export const oneLine = (value) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
/** Text from a platform or a model, made safe for one Markdown table cell. */
export function mdText(value) {
    return oneLine(value).replace(/[\\`*_{}[\]()<>#+!|~&]/g, '\\$&');
}

/** Replaces every secret (8 characters or more) in a text with ***. */
export function makeHider(secrets) {
    const list = secrets.filter((s) => typeof s === 'string' && s.length >= 8);
    return (text) => list.reduce((t, s) => t.split(s).join('***'), String(text));
}

/**
 * Sends every frame to the model, MODEL_CONCURRENCY at a time. Returns one result per frame, in the same order:
 * { description, model, usage } or { error }. An error marked `fatal` (wrong key, unknown model) stops the calls that
 * have not started yet.
 */
export async function describeFrames({ vision, frames, prompt, hide = String, concurrency = MODEL_CONCURRENCY }) {
    const results = new Array(frames.length);
    let next = 0;
    let stop = null;
    const lane = async () => {
        while (next < frames.length) {
            const i = next++;
            if (stop) {
                results[i] = { error: `Not sent: an earlier model error stopped the requests (${stop})` };
                continue;
            }
            const imageUrl = safeLink(frames[i].imageUrl);
            if (!imageUrl) {
                results[i] = { error: 'The row has no https image link, so the frame was not sent' };
                continue;
            }
            try {
                const r = await vision.describe({ imageUrl, text: frameText(prompt, frames[i]) });
                const text = typeof r?.text === 'string' ? r.text.trim() : '';
                results[i] = text ? { description: text, model: r.model ?? null, usage: r.usage ?? null } : { error: 'The model returned no text' };
            } catch (e) {
                const message = oneLine(hide(e?.message ?? e));
                results[i] = { error: message };
                if (e?.fatal) stop = stop ?? message;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, frames.length) }, lane));
    return results;
}

function when(run) {
    const iso = run?.finishedAt instanceof Date ? run.finishedAt.toISOString() : run?.finishedAt;
    return typeof iso === 'string' && iso.length >= 16 ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : 'unknown time';
}
const runLink = (id) => `https://console.apify.com/view/runs/${encodeURIComponent(id)}`;

function totalUsage(results) {
    let inputTokens = 0;
    let outputTokens = 0;
    let reported = false;
    for (const r of results) {
        if (!r?.usage) continue;
        reported = true;
        inputTokens += Number(r.usage.inputTokens) || 0;
        outputTokens += Number(r.usage.outputTokens) || 0;
    }
    return reported ? { inputTokens, outputTokens } : null;
}

/** The JSON summary: the run, the model, every frame with its description, and the links that gave no frames. */
export function toJson({ run, modelLabel, prompt, frames, results, problems }) {
    return {
        actor: ACTOR_ID,
        run: {
            id: run.id ?? null,
            status: run.status ?? null,
            statusMessage: run.statusMessage ?? null,
            finishedAt: run.finishedAt instanceof Date ? run.finishedAt.toISOString() : run.finishedAt ?? null,
            datasetId: run.defaultDatasetId ?? null,
        },
        model: modelLabel,
        prompt,
        frames: frames.map((f, i) => ({
            url: f.url ?? null,
            platform: f.platform ?? null,
            videoId: f.videoId ?? null,
            title: f.title ?? null,
            durationSec: f.durationSec ?? null,
            frameIndex: f.frameIndex ?? null,
            timestampSec: f.timestampSec ?? null,
            time: clock(f.timestampSec),
            imageKey: f.imageKey ?? null,
            imageUrl: f.imageUrl ?? null,
            width: f.width ?? null,
            height: f.height ?? null,
            format: f.format ?? null,
            description: results[i].description ?? null,
            model: results[i].model ?? null,
            error: results[i].error ?? null,
        })),
        linksWithoutFrames: problems.map((p) => ({ url: p.url ?? null, errorCode: p.errorCode ?? null, error: p.error ?? null })),
        usage: totalUsage(results),
    };
}

/** The Markdown summary: one table per video. */
export function toMarkdown(summary) {
    const { run, frames } = summary;
    const described = frames.filter((f) => f.description).length;
    const lines = [`# Frames described: ${described} of ${frames.length}`, ''];
    lines.push(`Apify run [${mdText(run.id)}](${runLink(run.id)}) of \`${ACTOR_ID}\`, finished ${when(run)}: **${mdText(run.status)}**.`);
    lines.push(`Model: ${mdText(summary.model)}.`, '');
    frames.forEach((f, i) => {
        const key = videoKey(f);
        if (i === 0 || videoKey(frames[i - 1]) !== key) {
            const link = safeLink(f.url);
            lines.push(`## ${mdText(f.title) || mdText(f.videoId) || 'Video'} (${mdText(f.platform)}, ${mdText(seconds(f.durationSec))})`, '');
            if (link) lines.push(`Video: <${link}>`, '');
            lines.push('| Time | Frame | Description |', '|---|---|---|');
        }
        const image = safeLink(f.imageUrl);
        const label = `frame ${Number.isInteger(f.frameIndex) ? f.frameIndex : '?'}`;
        const text = f.description ? mdText(f.description) : `*${mdText(f.error ?? 'no description')}*`;
        lines.push(`| ${f.time} | ${image ? `[${label}](${image})` : label} | ${text} |`);
        if (i === frames.length - 1 || videoKey(frames[i + 1]) !== key) lines.push('');
    });
    if (frames.length === 0) lines.push('No frames came back from the run.', '');
    if (summary.linksWithoutFrames.length) {
        lines.push('## Links that gave no frames', '', 'The Actor does not charge for these rows.', '');
        for (const p of summary.linksWithoutFrames) {
            lines.push(`- ${mdText(p.url)}: ${mdText(p.errorCode ?? 'error')}${p.error ? `. ${mdText(p.error)}` : ''}`);
        }
        lines.push('');
    }
    if (run.statusMessage) lines.push(`Status message of the run: ${mdText(run.statusMessage)}`, '');
    if (summary.usage) lines.push(`Model tokens: ${summary.usage.inputTokens} in, ${summary.usage.outputTokens} out.`, '');
    lines.push('Each frame link opens its image without an Apify token, for anyone who has the link, until the run\'s storage '
        + 'is deleted at the end of your Apify plan\'s data retention. Share this file with care.', '');
    return lines.join('\n');
}

export const MAY_HAVE_STARTED = 'A run may have started all the same. Look under Runs in Apify Console before you run this again, '
    + 'because a second run is paid again.';

const startedNote = (id) => `The run ${id} was started and may be charged. Its frames are in that run's storage, one row with a link each in its dataset. Run: ${runLink(id)}`;

/**
 * Starts the paid run. `starter` must be an Apify client made with `maxRetries: 0`: apify-client otherwise repeats the start
 * after a lost answer, and each repeat is another paid run. Only a 429 is tried again (3 times), because it means nothing was
 * started. An error gets `mayHaveStarted` unless Apify clearly refused the start.
 */
async function startRun(starter, input, options) {
    for (let retry = 1; ; retry++) {
        let run;
        try {
            run = await starter.actor(ACTOR_ID).start(input, options);
        } catch (e) {
            if (e?.statusCode === 429 && retry <= 3) {
                await new Promise((resolve) => { setTimeout(resolve, retry * 2000); });
                continue;
            }
            const refused = e?.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 408;
            throw Object.assign(new Error(e?.message ?? String(e)), { mayHaveStarted: !refused });
        }
        if (typeof run?.id !== 'string' || !run.id) throw Object.assign(new Error('Apify did not return a run'), { mayHaveStarted: true });
        return run;
    }
}

/**
 * Runs the Actor, reads its rows, describes the frames and writes the files. Returns { exitCode, summary };
 * never throws for an expected failure. `out` and `err` take one line each.
 */
export async function runPipeline({ apify, starter, vision, input, runOptions, prompt, outDir, out = console.log, err = console.error, hide = String }) {
    const say = (text) => out(hide(text));
    const warn = (text) => err(hide(text));

    let run;
    let startedId = null;
    try {
        const { log, ...startOptions } = runOptions; // `log` belongs to call(); waiting this way streams no log
        const { id } = await startRun(starter, input, startOptions);
        startedId = id;
        run = await apify.run(id).waitForFinish();
    } catch (e) {
        warn(`The Apify run could not be started or followed: ${oneLine(e?.message ?? e)}`);
        if (e?.mayHaveStarted) warn(MAY_HAVE_STARTED);
        if (startedId) warn(startedNote(startedId));
        return { exitCode: 1, summary: null };
    }

    let rows = [];
    if (run?.defaultDatasetId) {
        try {
            rows = await readAllItems(apify, run.defaultDatasetId);
        } catch (e) {
            warn(`Run ${run.id} ended with status ${run.status}, but its dataset ${run.defaultDatasetId} could not be read: ${oneLine(e?.message ?? e)}`);
            warn(startedNote(run.id));
            return { exitCode: 1, summary: null };
        }
    }

    const { frames, problems } = splitRows(rows);
    say(`Apify run ${run.id}: ${run.status}. Frames: ${frames.length}. Links that gave no frames: ${problems.length}.`);
    if (run.statusMessage) say(`Status message: ${oneLine(run.statusMessage)}`);
    if (frames.length) say(`Model: ${oneLine(vision.label)}. Sending ${frames.length} frame(s), ${MODEL_CONCURRENCY} at a time.`);

    const results = await describeFrames({ vision, frames, prompt, hide });
    const summary = toJson({ run, modelLabel: vision.label ?? 'unknown model', prompt, frames, results, problems });

    let current = null;
    for (const f of summary.frames) {
        const key = videoKey(f);
        if (key !== current) {
            current = key;
            say('');
            say(`${oneLine(f.title || f.videoId || 'Video')} (${oneLine(f.platform)}, ${seconds(f.durationSec)})  ${oneLine(f.url)}`);
        }
        say(`  ${f.time}  ${f.description ? oneLine(f.description) : `(no description: ${oneLine(f.error)})`}`);
    }
    if (summary.frames.length) say('');
    for (const p of summary.linksWithoutFrames) warn(`No frames from ${oneLine(p.url)}: ${oneLine(p.errorCode ?? 'error')}${p.error ? `: ${oneLine(p.error)}` : ''}`);

    await mkdir(outDir, { recursive: true });
    const jsonPath = path.join(outDir, 'descriptions.json');
    const mdPath = path.join(outDir, 'descriptions.md');
    await writeFile(jsonPath, `${hide(JSON.stringify(summary, null, 2))}\n`, 'utf8');
    await writeFile(mdPath, hide(toMarkdown(summary)), 'utf8');

    const described = summary.frames.filter((f) => f.description).length;
    say(`Descriptions: ${described} of ${summary.frames.length}.${summary.usage ? ` Model tokens: ${summary.usage.inputTokens} in, ${summary.usage.outputTokens} out.` : ''}`);
    say(`Written to ${jsonPath} and ${mdPath}`);

    let exitCode = 0;
    if (run.status !== 'SUCCEEDED') {
        warn(`The Apify run ${run.id} ended with status ${run.status}. The frames it delivered before that are in the files. Check the run: ${runLink(run.id)}`);
        exitCode = 1;
    }
    if (summary.frames.length === 0) {
        warn('No frames came back, so nothing was sent to the model.');
        exitCode = 1;
    } else if (described < summary.frames.length) {
        warn(`${summary.frames.length - described} frame(s) got no description; the reason is in the files.`);
        exitCode = 1;
    }
    return { exitCode, summary };
}

/** The real Apify client. Imported here, not at the top, so the tests run without the package. */
export async function createApifyClient(options) {
    const { ApifyClient } = await import('apify-client');
    return new ApifyClient(options);
}

/** The vision model from VISION_MODULE. */
export async function loadVisionModel({ env }) {
    const { createVisionModel } = await import(VISION_MODULE);
    return createVisionModel({ env });
}

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
    const out = deps.out ?? console.log;
    const err = deps.err ?? console.error;
    const hide = makeHider([env.APIFY_TOKEN, env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN]);
    let opts;
    let config;
    try {
        opts = parseArgs(argv);
        if (opts.help) {
            out(USAGE);
            return 0;
        }
        let text;
        try {
            text = await readFile(opts.config, 'utf8');
        } catch (e) {
            throw new ConfigError(`Could not read the config file ${opts.config}: ${e.message}`);
        }
        let raw;
        try {
            raw = JSON.parse(text);
        } catch (e) {
            throw new ConfigError(`${opts.config} is not valid JSON: ${e.message}`);
        }
        config = loadConfig(raw, { urls: opts.urls });
    } catch (e) {
        if (!(e instanceof ConfigError)) throw e;
        err(`Error: ${e.message}\n\n${USAGE}`);
        return 1;
    }

    if (!env.APIFY_TOKEN) {
        err('Error: APIFY_TOKEN is not set. Your token is in Apify Console under Settings > API & Integrations. Put it in .env (see .env.example).');
        return 1;
    }

    // The model is set up and checked first: if its key or model name is wrong, nothing is started (or paid) on Apify.
    let vision;
    try {
        vision = await (deps.loadVisionModel ?? loadVisionModel)({ env });
        if (typeof vision.preflight === 'function') await vision.preflight();
    } catch (e) {
        err(hide(`Error: the vision model is not ready: ${oneLine(e?.message ?? e)}. Nothing was started on Apify.`));
        return 1;
    }

    const create = deps.createApifyClient ?? createApifyClient;
    const apify = await create({ token: env.APIFY_TOKEN });
    const starter = await create({ token: env.APIFY_TOKEN, maxRetries: 0 }); // for the paid start only
    const { exitCode } = await runPipeline({ apify, starter, vision, ...config, outDir: opts.out, out, err, hide });
    return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().then((code) => { process.exitCode = code; }, (e) => {
        const hide = makeHider([process.env.APIFY_TOKEN, process.env.ANTHROPIC_API_KEY, process.env.ANTHROPIC_AUTH_TOKEN]);
        console.error(hide(`Error: ${oneLine(e?.message ?? e)}`));
        process.exitCode = 1;
    });
}
