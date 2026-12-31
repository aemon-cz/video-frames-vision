// Offline tests of vision/anthropic.mjs: the real @anthropic-ai/sdk with a stand-in `fetch`, so no request leaves this
// computer. They check the request the SDK would send and how answers and errors come back. Run `npm ci` first.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { DEFAULT_EFFORT, DEFAULT_MODEL, FALLBACK_BETA, createVisionModel } from '../vision/anthropic.mjs';

const KEY = `sk-ant-api03-${'StandIn'.repeat(6)}`; // made up
const IMAGE = 'https://api.apify.com/v2/key-value-stores/SampleStore00001/records/frame-direct-a157f6dffe66-0.jpg?signature=SampleSignature0';
const CREDENTIAL_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_PROFILE', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_LOG'];
const saved = {};

// The SDK reads the key from the environment itself, as in a real run.
before(() => {
    for (const k of CREDENTIAL_VARS) {
        saved[k] = process.env[k];
        delete process.env[k];
    }
    process.env.ANTHROPIC_API_KEY = KEY;
});
after(() => {
    for (const k of CREDENTIAL_VARS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
    }
});

const message = (extra = {}) => ({
    id: 'msg_standin', type: 'message', role: 'assistant', model: DEFAULT_MODEL,
    content: [{ type: 'text', text: '  A girl with a staff walks through a snowy mountain pass.  ' }],
    stop_reason: 'end_turn', stop_sequence: null, stop_details: null, usage: { input_tokens: 512, output_tokens: 21 }, ...extra,
});
const apiError = (type, text) => ({ type: 'error', error: { type, message: text } });

/** A stand-in for fetch: records each request and answers with handler(request) = { status, json }. */
function standInFetch(handler) {
    const seen = [];
    const fetch = async (input, init = {}) => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
        const headers = new Headers(init.headers ?? (typeof input === 'object' && 'headers' in input ? input.headers : undefined));
        const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
        const request = { method: init.method ?? 'GET', url, headers, body };
        seen.push(request);
        const { status = 200, json } = handler(request);
        return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_standin' } });
    };
    return { fetch, seen };
}

const model = (env, handler) => {
    const stand = standInFetch(handler);
    return { vision: createVisionModel({ env, clientOptions: { fetch: stand.fetch, maxRetries: 0 } }), seen: stand.seen };
};

test('a frame request: the image goes by its link, with the default model, low effort and the fallback beta; the key comes from ANTHROPIC_API_KEY', async () => {
    const { vision, seen } = model({}, () => ({ json: message() }));
    assert.equal(vision.label, 'claude-sonnet-5-6 (Anthropic)');
    const r = await vision.describe({ imageUrl: IMAGE, text: 'Describe it.\n\nThis frame is at 00:14.8.' });
    assert.deepEqual(r, { text: 'A girl with a staff walks through a snowy mountain pass.', model: DEFAULT_MODEL, usage: { inputTokens: 512, outputTokens: 21 } });

    assert.equal(seen.length, 1);
    const [req] = seen;
    assert.equal(req.method, 'POST');
    assert.equal(req.url.pathname, '/v1/messages');
    // SDK 1.x sends the key as "Authorization: Bearer"; older releases used "x-api-key". Either way it is the key from the environment.
    assert.ok(req.headers.get('authorization') === `Bearer ${KEY}` || req.headers.get('x-api-key') === KEY, 'the key from ANTHROPIC_API_KEY is sent');
    assert.ok(req.headers.get('anthropic-beta').split(',').map((s) => s.trim()).includes(FALLBACK_BETA));
    assert.equal(req.body.model, 'claude-sonnet-5-6');
    assert.equal(req.body.fallbacks, 'default');
    assert.deepEqual(req.body.output_config, { effort: DEFAULT_EFFORT });
    assert.equal(DEFAULT_EFFORT, 'low');
    assert.equal(req.body.thinking, undefined, 'thinking is left to the model');
    assert.ok(req.body.max_tokens >= 1024);
    assert.equal(req.body.messages.length, 1);
    assert.deepEqual(req.body.messages[0], {
        role: 'user',
        content: [
            { type: 'image', source: { type: 'url', url: IMAGE } },
            { type: 'text', text: 'Describe it.\n\nThis frame is at 00:14.8.' },
        ],
    });
    assert.equal(JSON.stringify(req.body).includes(KEY), false);
});

test('ANTHROPIC_MODEL and ANTHROPIC_EFFORT are used; "unset" sends no effort; an unknown effort is refused', async () => {
    const { vision, seen } = model({ ANTHROPIC_MODEL: ' claude-opus-5-6 ', ANTHROPIC_EFFORT: 'HIGH' }, () => ({ json: message({ model: 'claude-opus-5-6' }) }));
    assert.equal(vision.label, 'claude-opus-5-6 (Anthropic)');
    assert.equal((await vision.describe({ imageUrl: IMAGE, text: 't' })).model, 'claude-opus-5-6');
    assert.equal(seen[0].body.model, 'claude-opus-5-6');
    assert.deepEqual(seen[0].body.output_config, { effort: 'high' });

    const unset = model({ ANTHROPIC_EFFORT: 'unset' }, () => ({ json: message() }));
    await unset.vision.describe({ imageUrl: IMAGE, text: 't' });
    assert.equal(unset.seen[0].body.output_config, undefined);

    assert.throws(() => createVisionModel({ env: { ANTHROPIC_EFFORT: 'fast' } }), /ANTHROPIC_EFFORT must be one of low, medium, high, xhigh, max or "unset"/);
});

test('the check before the run looks the model up for free, and a wrong key or an unknown model is fatal, without the key in the message', async () => {
    const ok = model({}, () => ({ json: { id: DEFAULT_MODEL, type: 'model', display_name: 'Claude Sonnet 5.6', created_at: '2026-01-01T00:00:00Z' } }));
    await ok.vision.preflight();
    assert.equal(ok.seen.length, 1);
    assert.equal(ok.seen[0].method, 'GET');
    assert.equal(ok.seen[0].url.pathname, `/v1/models/${DEFAULT_MODEL}`);

    const wrongKey = model({}, () => ({ status: 401, json: apiError('authentication_error', 'invalid x-api-key') }));
    await assert.rejects(wrongKey.vision.preflight(), (e) => e.fatal === true && e.message === 'Anthropic API 401 (authentication_error): invalid x-api-key' && !e.message.includes(KEY));

    const unknown = model({ ANTHROPIC_MODEL: 'claude-nope-1' }, () => ({ status: 404, json: apiError('not_found_error', 'model: claude-nope-1') }));
    await assert.rejects(unknown.vision.preflight(), (e) => e.fatal === true && /is "claude-nope-1" a model your account can use\? Set ANTHROPIC_MODEL/.test(e.message));
    await assert.rejects(unknown.vision.describe({ imageUrl: IMAGE, text: 't' }), (e) => e.fatal === true);
});

test('a refusal, an empty answer and an image the service could not fetch are errors for that frame only', async () => {
    const refused = model({}, () => ({ json: message({ content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: null, explanation: null } }) }));
    await assert.rejects(refused.vision.describe({ imageUrl: IMAGE, text: 't' }), (e) => /declined to describe this frame/.test(e.message) && !e.fatal);

    const empty = model({}, () => ({ json: message({ content: [{ type: 'thinking', thinking: '', signature: 'x' }], stop_reason: 'max_tokens' }) }));
    await assert.rejects(empty.vision.describe({ imageUrl: IMAGE, text: 't' }), (e) => /no text \(stop reason: max_tokens\)/.test(e.message) && !e.fatal);

    const unfetchable = model({}, () => ({ status: 400, json: apiError('invalid_request_error', 'Unable to download the file. Please verify the URL and try again.') }));
    await assert.rejects(unfetchable.vision.describe({ imageUrl: IMAGE, text: 't' }), (e) => /^Anthropic API 400 \(invalid_request_error\): Unable to download/.test(e.message) && !e.fatal);
});

test('an organization that turned off images by URL is fatal at the first frame, with a hint', async () => {
    const off = model({}, () => ({ status: 400, json: apiError('invalid_request_error', 'organization_media_urls_disabled: images by URL are turned off for this organization') }));
    await assert.rejects(off.vision.describe({ imageUrl: IMAGE, text: 't' }), (e) => e.fatal === true && /turned off images by URL/.test(e.message) && !e.message.includes(KEY));
});

test('after a fallback the tokens of every attempt are counted, the declined one included', async () => {
    const usage = { input_tokens: 412, output_tokens: 264, iterations: [
        { type: 'message', model: DEFAULT_MODEL, input_tokens: 535, output_tokens: 0 },
        { type: 'fallback_message', model: 'claude-sonnet-5', input_tokens: 412, output_tokens: 264 },
    ] };
    const fb = model({}, () => ({ json: message({ model: 'claude-sonnet-5', usage, content: [
        { type: 'fallback', from: { model: DEFAULT_MODEL }, to: { model: 'claude-sonnet-5' }, trigger: { type: 'refusal', category: 'cyber' } },
        { type: 'text', text: 'A snowy pass.' },
    ] }) }));
    const r = await fb.vision.describe({ imageUrl: IMAGE, text: 't' });
    assert.deepEqual(r.usage, { inputTokens: 947, outputTokens: 264 });
    assert.equal(r.text, 'A snowy pass.');
    assert.equal(r.model, 'claude-sonnet-5');
});
