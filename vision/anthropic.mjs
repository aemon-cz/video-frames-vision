// vision/anthropic.mjs
//
// The only file that talks to the vision model. It sends one frame, by its image link, to Claude through the
// Anthropic Messages API (official SDK @anthropic-ai/sdk) and returns the text.
//
// To use another provider, write a module with the same export and point VISION_MODULE in frames-to-vision.mjs at it:
//   createVisionModel({ env }) -> {
//     label,                               a name for the logs, for example "claude-sonnet-5-6 (Anthropic)"
//     preflight(),                         optional: a free check before anything is started on Apify; throws if not ready
//     describe({ imageUrl, text }),        resolves to { text, model?, usage?: { inputTokens, outputTokens } }; throws for a
//   }                                      frame it could not describe (set err.fatal = true when later frames cannot work either)
//
// Environment:
//   ANTHROPIC_API_KEY   your API key. The SDK reads it itself; it is never printed. Without it, the SDK also takes
//                       ANTHROPIC_AUTH_TOKEN or a profile from `ant auth login`.
//   ANTHROPIC_MODEL     model id, default claude-sonnet-5-6
//   ANTHROPIC_EFFORT    low (default), medium, high, xhigh or max; "unset" leaves it out (for models without effort)

import Anthropic from '@anthropic-ai/sdk';

export const DEFAULT_MODEL = 'claude-sonnet-5-6';
export const DEFAULT_EFFORT = 'low';
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Server-side fallback (beta): if the model declines a frame for policy reasons, the API can run the same request on
// another model inside the same call, for the refusal categories that have a recommended fallback model. Some refusals
// are never retried (on Claude Sonnet 5.6: general_harms and reasoning_extraction); a frame still declined is an error.
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
// Room for the model's thinking and a short answer. Only the tokens the model writes are billed.
export const MAX_TOKENS = 4096;
const SYSTEM = 'You describe single still frames taken from a video. Answer with the description only, in plain text, without a heading.';

function readEffort(env) {
    const value = String(env.ANTHROPIC_EFFORT ?? '').trim().toLowerCase() || DEFAULT_EFFORT;
    if (value === 'unset') return null;
    if (!EFFORTS.includes(value)) throw new Error(`ANTHROPIC_EFFORT must be one of ${EFFORTS.join(', ')} or "unset" (got "${value}")`);
    return value;
}

/** An SDK error as a plain Error with a short message; `fatal` when no later frame can succeed either. */
function asError(e, model) {
    if (e instanceof Anthropic.APIError) {
        const body = e.error?.error; // the API's own { type, message }, when it sent one
        const err = new Error(`Anthropic API${e.status ? ` ${e.status}` : ''}${body?.type ? ` (${body.type})` : ''}: ${body?.message ?? e.message}`);
        err.fatal = e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError || e instanceof Anthropic.NotFoundError;
        if (e instanceof Anthropic.NotFoundError) err.message += ` (is "${model}" a model your account can use? Set ANTHROPIC_MODEL)`;
        // An organization that turned off images by URL: every later frame fails the same way, so stop at the first.
        if (/organization_media_urls_disabled/.test(`${e.message} ${JSON.stringify(e.error ?? {})}`)) {
            err.fatal = true;
            err.message += ' (your organization has turned off images by URL: Console, Capabilities; turn it on, or make the module send the image as base64)';
        }
        return err;
    }
    return e instanceof Error ? e : new Error(String(e));
}

/** Billed tokens: after a fallback, `usage.iterations` holds every attempt (the declined one is billed too). */
function tokensOf(usage) {
    const parts = Array.isArray(usage?.iterations) && usage.iterations.length ? usage.iterations : [usage ?? {}];
    return parts.reduce((t, u) => ({ inputTokens: t.inputTokens + (Number(u.input_tokens) || 0), outputTokens: t.outputTokens + (Number(u.output_tokens) || 0) }), { inputTokens: 0, outputTokens: 0 });
}

/** `clientOptions` go to the SDK client as they are (the tests pass a stand-in `fetch` there). */
export function createVisionModel({ env = process.env, clientOptions = {} } = {}) {
    const model = String(env.ANTHROPIC_MODEL ?? '').trim() || DEFAULT_MODEL;
    const effort = readEffort(env);
    // No key in code: the SDK finds the credentials in the environment.
    const client = new Anthropic(clientOptions);

    return {
        label: `${model} (Anthropic)`,

        /** Looks the model up (the Models API; no tokens). Fails on a wrong key or an unknown model id. */
        async preflight() {
            try {
                await client.models.retrieve(model);
            } catch (e) {
                throw asError(e, model);
            }
        },

        async describe({ imageUrl, text }) {
            let response;
            try {
                response = await client.beta.messages.create({
                    model,
                    max_tokens: MAX_TOKENS,
                    betas: [FALLBACK_BETA],
                    fallbacks: 'default',
                    ...(effort ? { output_config: { effort } } : {}),
                    system: SYSTEM,
                    messages: [{
                        role: 'user',
                        content: [
                            // The model's service downloads the image from this link itself.
                            { type: 'image', source: { type: 'url', url: imageUrl } },
                            { type: 'text', text },
                        ],
                    }],
                });
            } catch (e) {
                throw asError(e, model);
            }
            if (response.stop_reason === 'refusal') {
                const category = response.stop_details?.category;
                throw new Error(`The model declined to describe this frame${category ? ` (refusal category: ${category})` : ''}`);
            }
            const answer = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
            if (!answer) throw new Error(`The model returned no text (stop reason: ${response.stop_reason})`);
            return {
                text: answer,
                model: response.model ?? model,
                usage: tokensOf(response.usage),
            };
        },
    };
}
