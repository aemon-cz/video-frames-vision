// Offline tests of frames-to-vision.mjs against stand-ins for Apify and for the model (defined below).
// No token, no account, no internet, no cost. Run: npm test
// UPDATE_EXPECTED=1 npm test rewrites test/fixtures/expected/ (the output for test/fixtures/sintel-rows.json with a
// stand-in model). UPDATE_SAMPLE=1 npm test rewrites sample/console.txt from the real run saved in sample/; the two
// files of that run, sample/descriptions.json and sample/descriptions.md, are never rewritten by a test.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
    ACTOR_ID, ConfigError, DEFAULT_PROMPT, INPUT_FIELDS, MODEL_CONCURRENCY, ROW_FIELDS, SCRIPT_KEYS, VISION_MODULE, clock, frameText,
    createApifyClient, loadConfig, loadVisionModel, main, makeHider, mdText, parseArgs, splitRows,
} from '../frames-to-vision.mjs';

// ---------- stand-ins for the two services ----------
// fakeApify()   the parts of apify-client the script uses: actor(id).start(input, options), run(id).waitForFinish() and dataset(id).listItems({ offset, limit })
// fakeVision()  a model with the interface of vision/anthropic.mjs: label, preflight(), describe({ imageUrl, text })
// Both record what the script sent, so a test can check it.

function fakeApify({ run = {}, rows = [], callError = null, waitError = null, listError = null } = {}) {
    const calls = { call: [], listItems: [] };
    const theRun = {
        id: 'SampleRun0000001',
        status: 'SUCCEEDED',
        statusMessage: null,
        finishedAt: new Date('2026-12-30T22:54:24.000Z'), // apify-client gives dates as Date objects
        defaultDatasetId: 'SampleDataset001',
        ...run,
    };
    return {
        calls,
        actor(id) {
            return {
                async start(input, options) {
                    calls.call.push({ id, input, options });
                    if (callError) throw callError;
                    return { ...theRun, status: 'READY' };
                },
            };
        },
        run(id) {
            assert.equal(id, theRun.id);
            return {
                async waitForFinish() {
                    if (waitError) throw waitError;
                    return theRun;
                },
            };
        },
        dataset(id) {
            return {
                async listItems({ offset = 0, limit } = {}) {
                    calls.listItems.push({ id, offset, limit });
                    if (listError) throw listError;
                    const items = rows.slice(offset, limit === undefined ? undefined : offset + limit);
                    return { items, total: rows.length, offset, limit, count: items.length };
                },
            };
        },
    };
}

/**
 * `answer(call)` returns the text for one request (default: the same placeholder for every frame);
 * `failOn(call)` may return an Error to throw for that request. `delayMs` keeps requests open, to measure how many run at once.
 */
function fakeVision({ label = 'stand-in model', answer, failOn, preflightError = null, delayMs = 0, usage = null } = {}) {
    const calls = [];
    let open = 0;
    const stats = { peak: 0, preflights: 0 };
    return {
        label,
        calls,
        stats,
        async preflight() {
            stats.preflights += 1;
            if (preflightError) throw preflightError;
        },
        async describe(call) {
            calls.push(call);
            open += 1;
            stats.peak = Math.max(stats.peak, open);
            try {
                if (delayMs) await new Promise((resolve) => { setTimeout(resolve, delayMs); });
                const failure = failOn?.(call);
                if (failure) throw failure;
                return { text: answer ? answer(call) : 'Placeholder: the model\'s description of this frame goes here.', model: label, usage };
            } finally {
                open -= 1;
            }
        },
    };
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'frames-to-vision.mjs');
const readJson = async (p) => JSON.parse(await readFile(p, 'utf8'));
const lf = (s) => s.replace(/\r\n/g, '\n');
const FIXTURE = await readJson(path.join(ROOT, 'test', 'fixtures', 'sintel-rows.json'));
const CONFIG = await readJson(path.join(ROOT, 'frames.config.json'));
const SINTEL = 'https://media.w3.org/2010/05/sintel/trailer.mp4';
const APIFY_TOKEN = `apify_api_${'StandIn'.repeat(5)}`; // made up
const MODEL_KEY = `sk-ant-api03-${'StandIn'.repeat(6)}`; // made up
const FRAME_ROWS = FIXTURE.rows.filter((r) => r.status === 'ok');
const YOUTUBE_ROW = FIXTURE.rows.find((r) => r.status === 'error');
const FRAME_LINE = /^ {2}(\d\d:\d\d\.\d) {2}(.*)$/;

const frameRow = (n, extra = {}) => ({
    ...FRAME_ROWS[0], frameIndex: n, timestampSec: n * 2, imageKey: `frame-direct-a157f6dffe66-${n}.jpg`,
    imageUrl: `https://api.apify.com/v2/key-value-stores/SampleStore00001/records/frame-direct-a157f6dffe66-${n}.jpg?signature=s${n}`, ...extra,
});

/** Runs main() in this process with the stand-ins, and returns what came out. */
async function runMain({ config = CONFIG, configText = null, rows = FIXTURE.rows, run = FIXTURE.run, args = [], env = null, apify = null, vision = null } = {}) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'frames-vision-test-'));
    const cfg = path.join(dir, 'frames.config.json');
    const outDir = path.join(dir, 'out');
    await writeFile(cfg, configText ?? JSON.stringify(config), 'utf8');
    const fa = apify ?? fakeApify({ rows, run: { ...run, finishedAt: new Date(run.finishedAt) } });
    const fv = vision ?? fakeVision();
    const lines = [];
    const made = { apify: [], vision: [] };
    const code = await main(['--config', cfg, '--out', outDir, ...args], env ?? { APIFY_TOKEN, ANTHROPIC_API_KEY: MODEL_KEY }, {
        out: (l) => lines.push({ to: 'out', l }),
        err: (l) => lines.push({ to: 'err', l }),
        createApifyClient: async (opts) => { made.apify.push(opts); return fa; },
        loadVisionModel: async (opts) => { made.vision.push(opts); return fv; },
    });
    const file = async (name) => (existsSync(path.join(outDir, name)) ? readFile(path.join(outDir, name), 'utf8') : null);
    const pick = (to) => lines.filter((x) => x.to === to).map((x) => x.l).join('\n');
    return {
        code, apify: fa, vision: fv, made, dir, outDir,
        stdout: pick('out'), stderr: pick('err'), all: lines.map((x) => x.l).join('\n'),
        json: await file('descriptions.json'), md: await file('descriptions.md'),
    };
}

const frameLines = (stdout) => stdout.split('\n').map((l) => FRAME_LINE.exec(l)).filter(Boolean);
/** Everything runMain() printed, as the console shows it after `npm start` (output folder `out`). */
const consoleText = (r) => `${['descriptions.json', 'descriptions.md'].reduce((t, name) => t.split(path.join(r.outDir, name)).join(`out/${name}`), r.all)}\n`;
const describeCalls = (fv) => fv.calls;

// ---------- the config and the Actor input ----------

test('the shipped config is the Store example page input for the Sintel trailer, with a spending limit', () => {
    const { input, runOptions, prompt } = loadConfig(CONFIG);
    assert.deepEqual(input, { urls: [SINTEL], mode: 'count', framesPerVideo: 10, format: 'jpg' });
    assert.deepEqual(runOptions, { maxTotalChargeUsd: CONFIG.maxCostUsd, log: null });
    assert.equal(prompt, DEFAULT_PROMPT);
    assert.match(CONFIG._video, /Blender Foundation/);
    assert.match(CONFIG._video, /CC BY 3\.0/);
});

test('config mistakes are errors, not silent defaults', () => {
    const bad = [
        [{ urls: [] }, /at least one video link/],
        [{ urls: SINTEL }, /list of video links/],
        [{ urls: [1] }, /list of video links/],
        [{ urls: ['media.w3.org/2010/05/sintel/trailer.mp4'] }, /not a link/],
        [{ urls: Array.from({ length: 501 }, (_, i) => `${SINTEL}?n=${i}`) }, /at most 500/],
        [{ urls: undefined }, /list of video links/],
        [{ mode: 'all' }, /"mode" must be one of count, interval, scenes/],
        [{ format: 'gif' }, /"format" must be one of jpg, png, webp/],
        [{ framesPerVideo: 0 }, /"framesPerVideo" must be from 1 to 300/],
        [{ framesPerVideo: 301 }, /"framesPerVideo" must be from 1 to 300/],
        [{ framesPerVideo: 2.5 }, /"framesPerVideo" must be a whole number/],
        [{ framesPerVideo: '10' }, /"framesPerVideo" must be a whole number/],
        [{ maxFramesPerVideo: 301 }, /maxFramesPerVideo/],
        [{ intervalSec: 0.4 }, /"intervalSec" must be at least 0.5/],
        [{ sceneThreshold: 1 }, /"sceneThreshold" must be from 0.01 to 0.99/],
        [{ width: 8 }, /"width" must be from 16 to 4096/],
        [{ maxVideoMinutes: 11 }, /"maxVideoMinutes" must be from 0.1 to 10/],
        [{ startSec: -1 }, /startSec/],
        [{ endSec: 0 }, /endSec/],
        [{ startSec: 20, endSec: 10 }, /must be after "startSec"/],
        [{ startSec: 10, endSec: 10 }, /must be after "startSec"/],
        [{ maxCostUsd: 0 }, /above 0/],
        [{ maxCostUsd: -1 }, /above 0/],
        [{ maxCostUsd: '0.1' }, /above 0/],
        [{ maxCostUsd: undefined }, /above 0/],
        [{ prompt: '' }, /"prompt"/],
        [{ prompt: 5 }, /"prompt"/],
        [{ proxyConfiguration: { useApifyProxy: false } }, /Unknown key "proxyConfiguration"/],
        [{ frames: 10 }, /Unknown key "frames"/],
    ];
    for (const [change, message] of bad) {
        const raw = { ...CONFIG, ...change };
        for (const [k, v] of Object.entries(change)) if (v === undefined) delete raw[k];
        assert.throws(() => loadConfig(raw), (e) => e instanceof ConfigError && message.test(e.message), JSON.stringify(change).slice(0, 80));
    }
    assert.throws(() => loadConfig(null), ConfigError);
    assert.throws(() => loadConfig([]), ConfigError);
});

test('every Actor field takes the values of its schema range; notes are ignored; --url replaces urls', () => {
    const edges = {
        urls: Array.from({ length: 500 }, (_, i) => ` ${SINTEL}?n=${i} `), mode: 'scenes', framesPerVideo: 300, intervalSec: 0.5, sceneThreshold: 0.01,
        maxFramesPerVideo: 1, startSec: 0, endSec: 0.001, format: 'webp', width: 4096, maxVideoMinutes: 10,
    };
    const { input } = loadConfig({ _note: 'ignored', ...edges, maxCostUsd: 0.01, prompt: '  Name the colours.  ' });
    assert.equal(input.urls.length, 500);
    assert.equal(input.urls[0], `${SINTEL}?n=0`);
    assert.deepEqual(Object.keys(input).sort(), Object.keys(INPUT_FIELDS).sort());
    assert.equal(loadConfig({ ...CONFIG, prompt: '  Name the colours.  ' }).prompt, 'Name the colours.');
    for (const [k, v] of [['framesPerVideo', 1], ['sceneThreshold', 0.99], ['width', 16], ['maxVideoMinutes', 0.1], ['mode', 'interval'], ['format', 'png']]) {
        assert.equal(loadConfig({ ...CONFIG, [k]: v }).input[k], v, k);
    }
    const other = ['https://www.tiktok.com/@nasa/video/7724530628019948814', 'https://www.instagram.com/reel/DMflZnXOKUj'];
    assert.deepEqual(loadConfig(CONFIG, { urls: other }).input.urls, other);
    assert.deepEqual(loadConfig(CONFIG, { urls: [] }).input.urls, [SINTEL]);
    for (const key of Object.keys(CONFIG)) assert.ok(key.startsWith('_') || key in INPUT_FIELDS || SCRIPT_KEYS.includes(key), key);
});

test('arguments', () => {
    assert.deepEqual(parseArgs([]), { config: 'frames.config.json', out: 'out', urls: [], help: false });
    assert.deepEqual(parseArgs(['--config', 'a.json', '--out', 'x', '--url', 'https://a/1.mp4', '--url', 'https://a/2.mp4']),
        { config: 'a.json', out: 'x', urls: ['https://a/1.mp4', 'https://a/2.mp4'], help: false });
    assert.equal(parseArgs(['-h']).help, true);
    assert.throws(() => parseArgs(['--config']), /Missing value/);
    assert.throws(() => parseArgs(['--url', '--out', 'x']), /Missing value/);
    assert.throws(() => parseArgs(['--urls', 'x']), /Unknown argument/);
});

// ---------- end to end against the stand-ins ----------

test('a run end to end: the input and spending limit go to the Actor, each frame link goes to the model with its time, one line per frame in time order, exit 0', async () => {
    const shuffled = [YOUTUBE_ROW, ...[...FRAME_ROWS].reverse()]; // the dataset order is not the time order
    const r = await runMain({ rows: shuffled });
    assert.equal(r.code, 0, r.all);

    assert.equal(r.apify.calls.call.length, 1);
    const [call] = r.apify.calls.call;
    assert.equal(call.id, ACTOR_ID);
    assert.equal(ACTOR_ID, 'aemon/video-frame-extractor');
    assert.deepEqual(call.input, loadConfig(CONFIG).input);
    assert.deepEqual(call.options, { maxTotalChargeUsd: CONFIG.maxCostUsd }); // start() takes no `log`
    assert.deepEqual(r.made.apify, [{ token: APIFY_TOKEN }, { token: APIFY_TOKEN, maxRetries: 0 }]);
    assert.deepEqual(r.apify.calls.listItems, [{ id: FIXTURE.run.defaultDatasetId, offset: 0, limit: 1000 }]);

    assert.equal(r.vision.stats.preflights, 1);
    const calls = describeCalls(r.vision);
    assert.equal(calls.length, FRAME_ROWS.length);
    assert.deepEqual(calls.map((c) => c.imageUrl).sort(), FRAME_ROWS.map((f) => f.imageUrl).sort());
    assert.ok(!calls.some((c) => c.imageUrl.includes('youtube')), 'a link without frames is never sent to the model');
    const first = calls.find((c) => c.imageUrl === FRAME_ROWS[0].imageUrl);
    assert.equal(first.text, `${DEFAULT_PROMPT}\n\nThis frame is at 00:14.8 (14.833 s) of a video of 52.2 s.`);

    assert.deepEqual(frameLines(r.stdout).map((m) => m[1]), ['00:14.8', '00:20.5', '00:26.2', '00:31.8', '00:37.5', '00:43.2']);
    assert.ok(frameLines(r.stdout).every((m) => m[2].startsWith('Placeholder')));
    assert.match(r.stdout, /^trailer \(direct, 52\.2 s\) {2}https:\/\/media\.w3\.org\/2010\/05\/sintel\/trailer\.mp4$/m);
    assert.match(r.stderr, /No frames from https:\/\/www\.youtube\.com\/watch\?v=jNQXAC9IVRw: UNSUPPORTED_URL: YouTube links are not supported/);

    const json = JSON.parse(r.json);
    assert.equal(json.actor, ACTOR_ID);
    assert.equal(json.run.id, FIXTURE.run.id);
    assert.equal(json.run.finishedAt, FIXTURE.run.finishedAt);
    assert.equal(json.frames.length, 6);
    assert.deepEqual(json.frames.map((f) => f.frameIndex), [0, 1, 2, 3, 4, 5]);
    assert.ok(json.frames.every((f) => f.description && f.error === null && f.imageUrl.startsWith('https://')));
    assert.deepEqual(json.linksWithoutFrames, [{ url: YOUTUBE_ROW.url, errorCode: 'UNSUPPORTED_URL', error: YOUTUBE_ROW.error }]);
    assert.match(r.md, /^# Frames described: 6 of 6$/m);
    assert.match(r.md, /^\| 00:14\.8 \| \[frame 0\]\(https:\/\/api\.apify\.com\/v2\/key-value-stores\/SampleStore00001\/records\/frame-direct-a157f6dffe66-0\.jpg\?signature=SampleSignature0\) \| Placeholder/m);
    assert.match(r.md, /Share this file with care/);
    for (const text of [r.all, r.json, r.md]) {
        assert.ok(!text.includes(APIFY_TOKEN) && !text.includes(MODEL_KEY), 'no token in the output');
    }
});

test('no more than MODEL_CONCURRENCY model requests run at once, and every frame gets one request', async () => {
    const rows = Array.from({ length: 20 }, (_, n) => frameRow(n));
    const vision = fakeVision({ delayMs: 15 });
    const r = await runMain({ rows, vision });
    assert.equal(r.code, 0, r.all);
    assert.equal(MODEL_CONCURRENCY, 3);
    assert.equal(vision.stats.peak, MODEL_CONCURRENCY);
    assert.equal(describeCalls(vision).length, 20);
    assert.equal(new Set(describeCalls(vision).map((c) => c.imageUrl)).size, 20);
});

test('every page of the dataset is read', async () => {
    const rows = Array.from({ length: 2345 }, (_, n) => frameRow(n));
    const r = await runMain({ rows });
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(r.apify.calls.listItems.map((c) => c.offset), [0, 1000, 2000]);
    assert.equal(JSON.parse(r.json).frames.length, 2345);
});

test('links that give no frames are reported and never sent to the model; with no frame at all the exit code is 1', async () => {
    const r = await runMain({ rows: [YOUTUBE_ROW], run: { ...FIXTURE.run, statusMessage: 'Done: 0 videos, 0 frames, 1 failed.' } });
    assert.equal(r.code, 1);
    assert.equal(describeCalls(r.vision).length, 0);
    assert.match(r.stderr, /No frames came back, so nothing was sent to the model/);
    assert.match(r.stderr, /UNSUPPORTED_URL/);
    assert.match(r.md, /## Links that gave no frames/);
    assert.match(r.md, /No frames came back from the run/);
    assert.deepEqual(JSON.parse(r.json).frames, []);
});

test('a failed Actor run: the frames it delivered are still described and written, exit 1', async () => {
    const r = await runMain({ run: { ...FIXTURE.run, status: 'FAILED', statusMessage: 'Something broke' } });
    assert.equal(r.code, 1);
    assert.equal(describeCalls(r.vision).length, 6);
    assert.equal(JSON.parse(r.json).frames.filter((f) => f.description).length, 6);
    assert.match(r.stderr, /ended with status FAILED/);
    assert.match(r.md, /\*\*FAILED\*\*/);
});

test('the Actor cannot be started, or its dataset cannot be read: exit 1, nothing goes to the model, the token is hidden', async () => {
    const started = await runMain({ apify: fakeApify({ callError: Object.assign(new Error(`Unauthorized for token ${APIFY_TOKEN}`), { statusCode: 401 }) }) });
    assert.equal(started.code, 1);
    assert.match(started.stderr, /could not be started or followed: Unauthorized for token \*\*\*/);
    assert.equal(describeCalls(started.vision).length, 0);
    assert.equal(started.json, null);

    assert.doesNotMatch(started.all, /may have started/);
    const read = await runMain({ apify: fakeApify({ run: { status: 'SUCCEEDED' }, listError: new Error('dataset gone') }) });
    assert.equal(read.code, 1);
    assert.match(read.stderr, /could not be read: dataset gone/);
    assert.match(read.stderr, /frames are in that run's storage, one row with a link each in its dataset/);
    assert.equal(describeCalls(read.vision).length, 0);
    for (const r of [started, read]) assert.ok(!r.all.includes(APIFY_TOKEN));
});

/** Runs main() with the real apify-client against a local server; `answer(n, req, res)` handles the n-th start request. */
async function runAgainstServer(answer) {
    let starts = 0;
    const server = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            if (req.method === 'POST' && req.url.includes('/runs')) {
                starts += 1;
                return answer(starts, req, res);
            }
            res.writeHead(404, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ error: { type: 'record-not-found', message: 'not in the stand-in' } }));
        });
    });
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    try {
        const baseUrl = `http://127.0.0.1:${server.address().port}`;
        const dir = await mkdtemp(path.join(os.tmpdir(), 'frames-lost-'));
        const err = [];
        const code = await main(['--config', path.join(ROOT, 'frames.config.json'), '--out', path.join(dir, 'out')], { APIFY_TOKEN, ANTHROPIC_API_KEY: MODEL_KEY }, {
            out: () => {},
            err: (line) => err.push(line),
            loadVisionModel: async () => fakeVision(),
            createApifyClient: (options) => createApifyClient({ ...options, baseUrl }),
        });
        return { code, starts, stderr: err.join('\n') };
    } finally {
        server.closeAllConnections();
        server.close();
    }
}

const MAYBE = /A run may have started all the same\. Look under Runs in Apify Console before you run this again, because a second run is paid again\./;
const answerError = (res, status) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'stand-in', message: `answer ${status}` } }));
};

test('the answer to the start is lost after the run was created: one run only, and the message says to look in the Console', async () => {
    const r = await runAgainstServer((n, req) => req.socket.destroy());
    assert.equal(r.starts, 1);
    assert.equal(r.code, 1);
    assert.match(r.stderr, MAYBE);
});

test('a 408 on the start: not repeated, and a run may have started', async () => {
    const r = await runAgainstServer((n, req, res) => answerError(res, 408));
    assert.equal(r.starts, 1);
    assert.equal(r.code, 1);
    assert.match(r.stderr, MAYBE);
});

test('a 429 on the start is tried again 3 times, and nothing is said to have started', async () => {
    const r = await runAgainstServer((n, req, res) => answerError(res, 429));
    assert.equal(r.starts, 4);
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.stderr, /may have started|was started/);
});

test('the wait or the reading fails after a good start: the message names the run, and nothing is started again', async () => {
    const note = /The run SampleRun0000001 was started and may be charged\. Its frames are in that run's storage, one row with a link each in its dataset\. Run: https:\/\/console\.apify\.com\/view\/runs\/SampleRun0000001/;
    for (const failure of [{ waitError: new Error('connection lost') }, { listError: new Error('dataset gone') }]) {
        const r = await runMain({ apify: fakeApify(failure) });
        assert.equal(r.code, 1);
        assert.equal(r.apify.calls.call.length, 1);
        assert.match(r.all, note);
    }
});

test('a model error on one frame: the other frames are still described, the reason is in the files, exit 1', async () => {
    const vision = fakeVision({ failOn: (c) => (c.imageUrl.includes('-2.jpg') ? new Error(`Could not fetch the image (key ${MODEL_KEY})`) : null) });
    const r = await runMain({ vision });
    assert.equal(r.code, 1);
    const frames = JSON.parse(r.json).frames;
    assert.equal(frames.filter((f) => f.description).length, 5);
    assert.equal(frames[2].description, null);
    assert.equal(frames[2].error, 'Could not fetch the image (key ***)');
    assert.match(r.stdout, /^ {2}00:26\.2 {2}\(no description: Could not fetch the image \(key \*\*\*\)\)$/m);
    assert.match(r.md, /^# Frames described: 5 of 6$/m);
    assert.match(r.stderr, /1 frame\(s\) got no description/);
    assert.ok(!r.all.includes(MODEL_KEY) && !r.json.includes(MODEL_KEY) && !r.md.includes(MODEL_KEY));
});

test('a fatal model error (wrong key, unknown model) stops the requests that have not started', async () => {
    const fatal = Object.assign(new Error('Anthropic API 401: invalid x-api-key'), { fatal: true });
    const vision = fakeVision({ failOn: () => fatal, delayMs: 5 });
    const r = await runMain({ rows: Array.from({ length: 12 }, (_, n) => frameRow(n)), vision });
    assert.equal(r.code, 1);
    assert.ok(describeCalls(vision).length <= MODEL_CONCURRENCY, `sent ${describeCalls(vision).length}`);
    const frames = JSON.parse(r.json).frames;
    assert.equal(frames.filter((f) => /^Not sent: an earlier model error stopped the requests/.test(f.error)).length, 12 - describeCalls(vision).length);
});

test('the model check runs first: when it fails, nothing is started on Apify', async () => {
    const vision = fakeVision({ preflightError: new Error(`Anthropic API 401: invalid key ${MODEL_KEY}`) });
    const r = await runMain({ vision });
    assert.equal(r.code, 1);
    assert.equal(r.made.apify.length, 0, 'the Apify client is not even made');
    assert.equal(r.apify.calls.call.length, 0);
    assert.match(r.stderr, /the vision model is not ready: Anthropic API 401: invalid key \*\*\*\. Nothing was started on Apify\./);
    assert.ok(!r.all.includes(MODEL_KEY));
});

test('without APIFY_TOKEN nothing is loaded or started', async () => {
    const r = await runMain({ env: { ANTHROPIC_API_KEY: MODEL_KEY } });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /APIFY_TOKEN is not set/);
    assert.equal(r.made.vision.length, 0);
    assert.equal(r.made.apify.length, 0);
});

test('as a command: --help, a config mistake and a missing token end before any service is contacted', async () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(APIFY_|ANTHROPIC_)/.test(k)));
    const dir = await mkdtemp(path.join(os.tmpdir(), 'frames-vision-cli-'));
    const cli = (args) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: dir, env });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    const help = await cli(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /^Usage: node frames-to-vision\.mjs/);
    const missing = await cli(['--config', 'nope.json']);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /Could not read the config file nope\.json/);
    const noToken = await cli(['--config', path.join(ROOT, 'frames.config.json')]);
    assert.equal(noToken.code, 1);
    assert.match(noToken.stderr, /APIFY_TOKEN is not set/);
    assert.ok(!existsSync(path.join(dir, 'out')));
});

test('text from the platform and from the model is made safe in Markdown; only https links are linked or sent', async () => {
    const rows = [
        frameRow(0, { title: 'a|b *c* [x](javascript:alert(1))\nnext' }),
        frameRow(1, { imageUrl: 'http://api.apify.com/v2/key-value-stores/x/records/frame-1.jpg' }),
        frameRow(2, { imageUrl: 'https://example.com/a b.jpg' }),
    ];
    const vision = fakeVision({ answer: () => 'A sign reads | <b>OPEN</b> |\nand **more**' });
    const r = await runMain({ rows, vision });
    assert.equal(r.code, 1, 'two frames had no usable link');
    assert.deepEqual(describeCalls(vision).map((c) => c.imageUrl), [rows[0].imageUrl]);
    const tableLines = r.md.split('\n').filter((l) => l.startsWith('| 00:'));
    assert.equal(tableLines.length, 3);
    for (const line of tableLines) assert.equal(line.replace(/\\\|/g, '').split('|').length, 5, line);
    assert.ok(!r.md.includes('](javascript:') && !r.md.includes('<b>'));
    assert.match(r.md, /^## a\\\|b \\\*c\\\* \\\[x\\\]\\\(javascript:alert\\\(1\\\)\\\) next \(direct, 52\.2 s\)$/m);
    assert.match(r.md, /\| frame 1 \| \*The row has no https image link, so the frame was not sent\* \|/);
    assert.ok(!r.stdout.includes('\nnext'), 'one line per frame in the log');
});

test('times and the text sent with a frame', () => {
    assert.equal(clock(0), '00:00.0');
    assert.equal(clock(14.833), '00:14.8');
    assert.equal(clock(59.96), '01:00.0');
    assert.equal(clock(600), '10:00.0');
    assert.equal(clock(null), '--:--.-');
    assert.equal(frameText('P', { timestampSec: 2, durationSec: null }), 'P\n\nThis frame is at 00:02.0 (2 s) of a video of unknown length.');
    assert.equal(frameText('P', {}), 'P\n\nThe time of this frame in the video is not known.');
    assert.equal(mdText('a|b\nc'), 'a\\|b c');
    assert.equal(makeHider(['short', 'longsecret1'])('short longsecret1'), 'short ***');
    const { frames, problems } = splitRows([null, { status: 'error' }, frameRow(1, { url: 'https://b/2.mp4', videoId: 'v2' }), frameRow(3), frameRow(1)]);
    assert.equal(problems.length, 1);
    assert.deepEqual(frames.map((f) => `${f.videoId}:${f.frameIndex}`), ['v2:1', 'direct-a157f6dffe66:1', 'direct-a157f6dffe66:3']);
});

test('the real Apify client and the model module load from the script (nothing is sent)', async () => {
    const client = await createApifyClient({ token: APIFY_TOKEN });
    assert.equal(typeof client.actor(ACTOR_ID).call, 'function');
    assert.equal(typeof client.dataset('SampleDataset001').listItems, 'function');
    const vision = await loadVisionModel({ env: {} });
    assert.equal(vision.label, 'claude-sonnet-5-6 (Anthropic)');
    assert.equal(typeof vision.preflight, 'function');
    assert.equal(typeof vision.describe, 'function');
});

// ---------- files that must stay in step with the script ----------

const SAMPLE_DIR = path.join(ROOT, 'sample');
const EXPECTED_DIR = path.join(ROOT, 'test', 'fixtures', 'expected');

/** Compares each text with its file in `dir`; with `update`, writes the files first. */
async function sameAsFiles(dir, files, update, hint) {
    if (update) {
        await mkdir(dir, { recursive: true });
        for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text, 'utf8');
    }
    for (const [name, text] of Object.entries(files)) {
        const shown = path.relative(ROOT, path.join(dir, name)).split(path.sep).join('/');
        assert.equal(lf(await readFile(path.join(dir, name), 'utf8')), lf(text), `${shown} is out of date: ${hint}`);
    }
}

test('test/fixtures/expected/ is the output of the script for test/fixtures/sintel-rows.json with the stand-in model', async () => {
    const r = await runMain();
    assert.equal(r.code, 0, r.all);
    const files = { 'console.txt': consoleText(r), 'descriptions.json': r.json, 'descriptions.md': r.md };
    await sameAsFiles(EXPECTED_DIR, files, process.env.UPDATE_EXPECTED === '1', 'run UPDATE_EXPECTED=1 npm test');
});

// sample/ holds the two files of a real run (31 Dec 2026, Apify run GhlFbTt54UKvcseZA, claude-sonnet-5-6 at effort low),
// with the signatures of the image links cut, and four of its frames. The console text of that run was not saved.
// replayRun() and replayVision() give the script that run's rows and the model's saved answers again, so the script
// prints its console text once more (sample/console.txt) and must write the same two files.
const SAMPLE = await readJson(path.join(SAMPLE_DIR, 'descriptions.json'));

function replayRun(sample) {
    const rows = [
        ...sample.frames.map((f) => ({
            status: 'ok', url: f.url, platform: f.platform, videoId: f.videoId, title: f.title, durationSec: f.durationSec,
            frameIndex: f.frameIndex, timestampSec: f.timestampSec, imageKey: f.imageKey, imageUrl: f.imageUrl,
            width: f.width, height: f.height, format: f.format,
        })),
        ...sample.linksWithoutFrames.map((p) => ({ status: 'error', url: p.url, errorCode: p.errorCode, error: p.error })),
    ];
    const { id, status, statusMessage, finishedAt, datasetId } = sample.run;
    return { rows, run: { id, status, statusMessage, finishedAt, defaultDatasetId: datasetId } };
}

/** The model's saved answers. descriptions.json keeps the run's token totals only, not each frame's: they come with the first frame. */
function replayVision(sample) {
    const byLink = new Map(sample.frames.map((f) => [f.imageUrl, f]));
    const first = sample.frames[0]?.imageUrl;
    const calls = [];
    const stats = { preflights: 0 };
    return {
        label: sample.model,
        calls,
        stats,
        async preflight() {
            stats.preflights += 1;
        },
        async describe(call) {
            calls.push(call);
            const f = byLink.get(call.imageUrl);
            if (!f?.description) throw new Error(f?.error ?? 'This link is not in the sample');
            return { text: f.description, model: f.model, usage: call.imageUrl === first ? sample.usage : null };
        },
    };
}

test('sample/ is a real run: given its rows and the model\'s answers again, the script writes the same two files and prints sample/console.txt', async () => {
    assert.equal(SAMPLE.actor, ACTOR_ID);
    assert.deepEqual(
        [SAMPLE.run.id, SAMPLE.run.status, SAMPLE.run.statusMessage, SAMPLE.run.finishedAt],
        ['GhlFbTt54UKvcseZA', 'SUCCEEDED', 'Done: 1 video, 10 frames, 0 failed.', '2026-12-31T05:08:19.009Z'],
    );
    assert.equal(SAMPLE.model, 'claude-sonnet-5-6 (Anthropic)');
    assert.equal(SAMPLE.prompt, DEFAULT_PROMPT);
    assert.equal(SAMPLE.frames.length, CONFIG.framesPerVideo, 'the shipped config: 10 frames');
    assert.ok(SAMPLE.frames.every((f) => f.url === CONFIG.urls[0] && f.format === CONFIG.format && f.width === 720 && f.height === 404));
    assert.ok(SAMPLE.frames.every((f) => f.description && f.model === 'claude-sonnet-5-6' && f.error === null));
    assert.deepEqual(SAMPLE.linksWithoutFrames, []);
    assert.deepEqual(SAMPLE.usage, { inputTokens: 5130, outputTokens: 870 });
    assert.ok(SAMPLE.frames.every((f) => f.imageUrl.endsWith('?signature=…')), 'the signatures of the image links are cut');

    const vision = replayVision(SAMPLE);
    const r = await runMain({ ...replayRun(SAMPLE), vision });
    assert.equal(r.code, 0, r.all);
    assert.equal(vision.calls.length, 10);
    const stale = 'the script no longer writes it as it did for the real run; sample/ then needs a new real run';
    assert.equal(lf(r.json), lf(await readFile(path.join(SAMPLE_DIR, 'descriptions.json'), 'utf8')), `sample/descriptions.json: ${stale}`);
    assert.equal(lf(r.md), lf(await readFile(path.join(SAMPLE_DIR, 'descriptions.md'), 'utf8')), `sample/descriptions.md: ${stale}`);

    const text = consoleText(r);
    await sameAsFiles(SAMPLE_DIR, { 'console.txt': text }, process.env.UPDATE_SAMPLE === '1', 'run UPDATE_SAMPLE=1 npm test');
    assert.match(text, /^Apify run GhlFbTt54UKvcseZA: SUCCEEDED\. Frames: 10\. Links that gave no frames: 0\.$/m);
    assert.match(text, /^Status message: Done: 1 video, 10 frames, 0 failed\.$/m);
    assert.match(text, /^Model: claude-sonnet-5-6 \(Anthropic\)\. Sending 10 frame\(s\), 3 at a time\.$/m);
    assert.deepEqual(frameLines(text).map((m) => m[1]), SAMPLE.frames.map((f) => f.time));
    assert.deepEqual(frameLines(text).map((m) => m[2]), SAMPLE.frames.map((f) => f.description));
    assert.match(text, /^Descriptions: 10 of 10\. Model tokens: 5130 in, 870 out\.$/m);
    assert.equal(r.stderr, '', 'the real run had nothing to warn about');
});

test('the README\'s frame table shows the four JPGs in sample/frames/ with their times and descriptions from the real run', async () => {
    const readme = lf(await readFile(path.join(ROOT, 'README.md'), 'utf8'));
    const rows = [...readme.matchAll(/^\| <img src="sample\/frames\/frame-(\d+)\.jpg" width="240" alt="[^"]+"> \| (\d\d:\d\d\.\d) \| (.+) \|$/gm)];
    assert.deepEqual(rows.map((m) => Number(m[1])), [1, 4, 6, 7]);
    for (const [, n, time, description] of rows) {
        const f = SAMPLE.frames.find((x) => x.frameIndex === Number(n));
        assert.equal(time, f.time, `frame ${n}`);
        assert.equal(description, f.description, `frame ${n}: the description is copied exactly`);
        const jpg = await readFile(path.join(SAMPLE_DIR, 'frames', `frame-${n}.jpg`));
        assert.deepEqual([...jpg.subarray(0, 3)], [0xff, 0xd8, 0xff], `sample/frames/frame-${n}.jpg is a JPEG`);
    }
    assert.deepEqual((await readdir(path.join(SAMPLE_DIR, 'frames'))).sort(), rows.map((m) => `frame-${m[1]}.jpg`).sort(), 'no other files in sample/frames/');
    assert.match(readme, /^Sintel trailer © Blender Foundation \| \[durian\.blender\.org\]\(https:\/\/durian\.blender\.org\/\), \[CC BY 3\.0\]\(https:\/\/creativecommons\.org\/licenses\/by\/3\.0\/\)$/m);
});

test('FIELDS.md lists every Actor input field the script can send and every row field it reads', async () => {
    const fields = await readFile(path.join(ROOT, 'FIELDS.md'), 'utf8');
    const section = (title) => {
        const start = fields.indexOf(title);
        assert.ok(start >= 0, `FIELDS.md has no "${title}"`);
        const end = fields.indexOf('\n## ', start + 1);
        return fields.slice(start, end === -1 ? undefined : end);
    };
    const listed = (text) => new Set([...text.matchAll(/^\| `([A-Za-z]+)` \|/gm)].map((m) => m[1]));
    assert.deepEqual([...listed(section('## Actor input fields'))].sort(), Object.keys(INPUT_FIELDS).sort());
    assert.deepEqual([...listed(section('## Output fields'))].sort(), [...ROW_FIELDS].sort());
    assert.match(fields, /maxTotalChargeUsd/);
});

test('the README shows the shipped config and the console output of the real run in sample/, and names the model module', async () => {
    const readme = lf(await readFile(path.join(ROOT, 'README.md'), 'utf8'));
    const block = (after, lang) => {
        const start = readme.indexOf(`\`\`\`${lang}\n`, readme.indexOf(after));
        return readme.slice(start + lang.length + 4, readme.indexOf('```', start + 3));
    };
    assert.deepEqual(JSON.parse(block('## frames.config.json', 'json')), CONFIG);
    assert.equal(block('## What it does', 'text'), lf(await readFile(path.join(ROOT, 'sample', 'console.txt'), 'utf8')));
    assert.ok(readme.includes(VISION_MODULE.replace('./', '')));
    assert.ok(readme.includes('claude-sonnet-5-6'));
});
