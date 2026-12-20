/**
 * AI Chat Translation — a SillyTavern extension.
 *
 * Translates chat messages with an LLM instead of a classic machine translator.
 *
 * Backends:
 *   - "st"      – the currently connected SillyTavern API (via generateRaw)
 *   - "custom"  – any OpenAI-compatible endpoint, proxied through the
 *                 SillyTavern server using the "Custom (OpenAI-compatible)" key.
 *
 * Translations are cached per message in `message.extra.ai_translate` together
 * with a hash of the source text, so nothing is translated twice and stale
 * translations (after edits/swipes) are detected automatically.
 */

import {
    eventSource,
    event_types,
    generateRaw,
    getRequestHeaders,
    messageFormatting,
    reloadCurrentChat,
    saveChatDebounced,
    saveSettingsDebounced,
    substituteParams,
    updateMessageBlock,
} from '../../../../script.js';
import { extension_settings, getContext, renderExtensionTemplateAsync } from '../../../extensions.js';
import { translate } from '../../../i18n.js';
import { POPUP_TYPE, callGenericPopup } from '../../../popup.js';
import { updateReasoningUI } from '../../../reasoning.js';
import { SECRET_KEYS, findSecret, secret_state } from '../../../secrets.js';
import { SlashCommand } from '../../../slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } from '../../../slash-commands/SlashCommandArgument.js';
import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js';
import { chat_completion_sources, getChatCompletionModel } from '../../../openai.js';

const MODULE = 'ai_translate';
const EXT_PATH = 'third-party/ai-translate';
const LOG_PREFIX = '[AI Translate]';
const CONTEXT_MAX_CHARS = 600;

const AUTO_MODE = Object.freeze({ NONE: 'none', RESPONSES: 'responses', INPUTS: 'inputs', BOTH: 'both' });
const BACKEND = Object.freeze({ ST: 'st', CUSTOM: 'custom', SOURCE: 'source' });
const DISPLAY_MODE = Object.freeze({ BELOW: 'below', REPLACE: 'replace' });

const defaultSettings = Object.freeze({
    enabled: true,
    backend: BACKEND.ST,
    custom_url: '',
    custom_model: '',
    source_profile_id: '',
    source: '',
    source_model: '',
    source_url: '',
    target_language: 'German',
    internal_language: 'English',
    auto_mode: AUTO_MODE.RESPONSES,
    display_mode: DISPLAY_MODE.BELOW,
    show_outgoing: true,
    context_messages: 4,
    temperature: 0.3,
    max_tokens: 1024,
    translate_reasoning: true,
    custom_prompt: '',
});

/** Placeholders: {{lang}} (target language), {{speaker}} ("user" or "character"); {{user}}/{{char}} are resolved by SillyTavern. */
const DEFAULT_PROMPT = `You are an expert literary translator working on a roleplay chat between {{user}} (the user) and {{char}} (the character).
Translate the text enclosed in [TEXT] ... [/TEXT] into {{lang}}.

Rules:
- Output ONLY the translation. No preamble, no explanation, no quotation marks around the whole text, no "Translation:" label, no repeated tags.
- Faithfully preserve meaning, tone, register, emotion and style. Match the voice of {{speaker}}.
- Preserve formatting exactly: *actions in asterisks*, "quoted speech", markdown, code blocks, HTML tags, line breaks, emoji and numbers.
- Keep proper names, places and invented or fantasy terms untranslated unless the text itself already uses a translated form.
- The chat excerpt in [CONTEXT] ... [/CONTEXT] is for reference only. Use it to resolve pronouns, forms of address (e.g. du/Sie), ambiguity and terminology. Never translate, repeat or comment on it.
- If the text is already entirely in {{lang}}, return it unchanged.`;

// ---------------------------------------------------------------------------------------------------------------------
// Configured SillyTavern endpoints (chat completion sources)
// ---------------------------------------------------------------------------------------------------------------------

const SOURCE = chat_completion_sources;

/** API key slot per chat completion source – mirrors SillyTavern's internal `apiSourceConfig`. */
const SOURCE_KEYS = {
    [SOURCE.OPENAI]: SECRET_KEYS.OPENAI,
    [SOURCE.CLAUDE]: SECRET_KEYS.CLAUDE,
    [SOURCE.OPENROUTER]: SECRET_KEYS.OPENROUTER,
    [SOURCE.AI21]: SECRET_KEYS.AI21,
    [SOURCE.MAKERSUITE]: SECRET_KEYS.MAKERSUITE,
    [SOURCE.MISTRALAI]: SECRET_KEYS.MISTRALAI,
    [SOURCE.CUSTOM]: SECRET_KEYS.CUSTOM,
    [SOURCE.COHERE]: SECRET_KEYS.COHERE,
    [SOURCE.PERPLEXITY]: SECRET_KEYS.PERPLEXITY,
    [SOURCE.GROQ]: SECRET_KEYS.GROQ,
    [SOURCE.ELECTRONHUB]: SECRET_KEYS.ELECTRONHUB,
    [SOURCE.CHUTES]: SECRET_KEYS.CHUTES,
    [SOURCE.NANOGPT]: SECRET_KEYS.NANOGPT,
    [SOURCE.DEEPSEEK]: SECRET_KEYS.DEEPSEEK,
    [SOURCE.AIMLAPI]: SECRET_KEYS.AIMLAPI,
    [SOURCE.XAI]: SECRET_KEYS.XAI,
    [SOURCE.POLLINATIONS]: SECRET_KEYS.POLLINATIONS,
    [SOURCE.MOONSHOT]: SECRET_KEYS.MOONSHOT,
    [SOURCE.FIREWORKS]: SECRET_KEYS.FIREWORKS,
    [SOURCE.COMETAPI]: SECRET_KEYS.COMETAPI,
    [SOURCE.AZURE_OPENAI]: SECRET_KEYS.AZURE_OPENAI,
    [SOURCE.ZAI]: SECRET_KEYS.ZAI,
    [SOURCE.SILICONFLOW]: SECRET_KEYS.SILICONFLOW,
    [SOURCE.WORKERS_AI]: SECRET_KEYS.WORKERS_AI,
    [SOURCE.MINIMAX]: SECRET_KEYS.MINIMAX,
};

/** Sources that work without an API key. */
const KEYLESS_SOURCES = new Set([SOURCE.CUSTOM, SOURCE.POLLINATIONS]);

/** Sources that need a special auth flow (service-account JSON) and are therefore not offered. */
const UNSUPPORTED_SOURCES = new Set([SOURCE.VERTEXAI]);

const SOURCE_LABELS = {
    [SOURCE.OPENAI]: 'OpenAI',
    [SOURCE.CLAUDE]: 'Anthropic Claude',
    [SOURCE.OPENROUTER]: 'OpenRouter',
    [SOURCE.AI21]: 'AI21',
    [SOURCE.MAKERSUITE]: 'Google AI Studio',
    [SOURCE.MISTRALAI]: 'Mistral AI',
    [SOURCE.CUSTOM]: 'Custom (OpenAI-compatible)',
    [SOURCE.COHERE]: 'Cohere',
    [SOURCE.PERPLEXITY]: 'Perplexity',
    [SOURCE.GROQ]: 'Groq',
    [SOURCE.ELECTRONHUB]: 'ElectronHub',
    [SOURCE.CHUTES]: 'Chutes',
    [SOURCE.NANOGPT]: 'NanoGPT',
    [SOURCE.DEEPSEEK]: 'DeepSeek',
    [SOURCE.AIMLAPI]: 'AI/ML API',
    [SOURCE.XAI]: 'xAI',
    [SOURCE.POLLINATIONS]: 'Pollinations',
    [SOURCE.MOONSHOT]: 'Moonshot',
    [SOURCE.FIREWORKS]: 'Fireworks',
    [SOURCE.COMETAPI]: 'CometAPI',
    [SOURCE.AZURE_OPENAI]: 'Azure OpenAI',
    [SOURCE.ZAI]: 'Z.AI',
    [SOURCE.SILICONFLOW]: 'SiliconFlow',
    [SOURCE.WORKERS_AI]: 'Cloudflare Workers AI',
    [SOURCE.MINIMAX]: 'MiniMax',
};

/** Selectable sources in display order. */
const SELECTABLE_SOURCES = Object.values(SOURCE).filter((s) => !UNSUPPORTED_SOURCES.has(s));

/** Connection profiles of the Connection Manager extension that describe a chat completion source. */
function getChatProfiles() {
    const profiles = getContext()?.extensionSettings?.connectionManager?.profiles;
    if (!Array.isArray(profiles)) {
        return [];
    }
    return profiles.filter((p) => p && typeof p === 'object' && p.mode === 'cc' && typeof p.api === 'string' && p.api);
}

/**
 * Resolves the endpoint configuration for the "configured source" backend.
 * A selected connection profile is the source of truth; the manual fields are used otherwise.
 * @returns {{profile: object|null, source: string, model: string, url: string, label: string}}
 */
function resolveSourceConfig() {
    const profile = getChatProfiles().find((p) => p.id === settings.source_profile_id) ?? null;
    const fromProfile = profile
        ? { source: String(profile.api ?? ''), model: String(profile.model ?? ''), url: String(profile['api-url'] ?? '') }
        : { source: '', model: '', url: '' };
    const source = fromProfile.source || String(settings.source ?? '');
    const model = fromProfile.model || String(settings.source_model ?? '');
    const url = (fromProfile.url || String(settings.source_url ?? '')).trim().replace(/\/+$/, '');
    const label = translate(SOURCE_LABELS[source] ?? source);
    return { profile, source, model, url, label: `${label}${model ? ` · ${model}` : ''}` };
}

/** Sources whose SillyTavern model `<select>` id does not follow the `model_<source>_select` pattern. */
const SOURCE_SELECT_IDS = { [SOURCE.MAKERSUITE]: 'google' };

/** Request fields that SillyTavern's server evaluates per source (endpoint variants, account ids, reasoning, …). */
const PASSTHROUGH_FIELDS = [
    'zai_endpoint',
    'siliconflow_endpoint',
    'workers_ai_account_id',
    'custom_include_headers',
    'include_reasoning',
    'reasoning_effort',
    'allow_fallbacks',
    'use_fallback',
];

/**
 * Model list that SillyTavern ships as a static `<select>` for a source (Z.AI, DeepSeek, xAI, Groq, …).
 * These sources have no `/status` branch on the server, so the list can only come from here.
 * @param {string} source Chat completion source
 * @returns {string[]} Model ids
 */
function getStaticModelOptions(source) {
    if (!source) {
        return [];
    }
    const id = SOURCE_SELECT_IDS[source] ?? source;
    return $(`#model_${id}_select option`).map((_, option) => String(option.value).trim()).filter(Boolean).get();
}

/** The model SillyTavern has currently saved for the given source (SillyTavern keeps one model field per source). */
function getSTModelForSource(source) {
    const cc = getContext()?.chatCompletionSettings;
    if (!cc || !source) {
        return '';
    }
    try {
        return String(getChatCompletionModel({ ...cc, chat_completion_source: source }) ?? '').trim();
    } catch {
        return '';
    }
}

/** Copies the per-source request fields from the user's current SillyTavern chat completion settings. */
function sourcePassthrough() {
    const cc = getContext()?.chatCompletionSettings ?? {};
    const out = {};
    for (const field of PASSTHROUGH_FIELDS) {
        const value = cc[field];
        if (value !== undefined && value !== null && value !== '') {
            out[field] = value;
        }
    }
    return out;
}

let lastAutoFetchedSource = null;

function fillModelDatalist(ids) {
    $('#ai_translate_source_models').html(ids.map((id) => `<option value="${String(id).replace(/"/g, '&quot;')}"></option>`).join(''));
}

/** Offers models right after a source is chosen: static list from SillyTavern immediately, then a silent live fetch when possible. */
function offerModels(source) {
    if (!source) {
        return;
    }
    const staticOptions = getStaticModelOptions(source);
    if (staticOptions.length) {
        fillModelDatalist(staticOptions);
    }
    // Static-only sources get a live attempt too (plugin / direct); dynamic ones need a saved key; custom needs a URL first.
    const wantsLive = staticOptions.length
        ? LIVE_LIST_PLUGIN_SOURCES.has(source)
        : (source !== SOURCE.CUSTOM && Boolean(secret_state[SOURCE_KEYS[source]]));
    if (wantsLive && lastAutoFetchedSource !== source) {
        lastAutoFetchedSource = source;
        fetchSourceModels({ silent: true });
    }
}

/**
 * Sources whose provider has a /models endpoint but no /status route on SillyTavern's server
 * (SillyTavern only ships a static list for them). The live list comes from the optional
 * server plugin `ai-translate-models` (or, if keys are readable, directly from the provider).
 */
const LIVE_LIST_PLUGIN_SOURCES = new Set([SOURCE.ZAI]);

const MODEL_LIST_PLUGIN_URL = '/api/plugins/ai-translate-models/models';

/** Direct provider /models base URLs (browser-side; only usable when SillyTavern exposes the key via findSecret). */
const DIRECT_MODEL_ENDPOINTS = {
    [SOURCE.ZAI]: (cc) => (cc.zai_endpoint === 'coding' ? 'https://api.z.ai/api/coding/paas/v4' : 'https://api.z.ai/api/paas/v4'),
};

function parseModelIds(json) {
    const list = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
    return list.map((m) => (typeof m === 'string' ? m : String(m?.id ?? m?.name ?? ''))).filter(Boolean);
}

/** Live list via SillyTavern's /status route (works for sources with a server branch). */
async function fetchModelsViaStatus(source, url) {
    const body = { chat_completion_source: source, ...sourcePassthrough() };
    if (source === SOURCE.CUSTOM) {
        body.custom_url = url;
    }
    const response = await fetch('/api/backends/chat-completions/status', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(body),
    });
    const json = await response.json().catch(() => null);
    const ids = parseModelIds(json);
    if (!response.ok || json?.error || ids.length === 0) {
        throw new Error(json?.error?.message || response.statusText || 'empty');
    }
    return ids;
}

/** Live list via the optional server plugin (uses the stored key server-side). */
async function fetchModelsViaPlugin(source) {
    const response = await fetch(MODEL_LIST_PLUGIN_URL, {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ chat_completion_source: source, ...sourcePassthrough() }),
    });
    if (response.status === 404) {
        const error = new Error('plugin not installed');
        error.pluginMissing = true;
        throw error;
    }
    const json = await response.json().catch(() => null);
    const ids = parseModelIds(json);
    if (!response.ok || json?.error || ids.length === 0) {
        throw new Error(json?.error || response.statusText || 'empty');
    }
    return ids;
}

/** Live list directly from the provider; only possible when SillyTavern lets the client read the key. */
async function fetchModelsDirect(source) {
    const cc = getContext()?.chatCompletionSettings ?? {};
    const baseUrl = DIRECT_MODEL_ENDPOINTS[source]?.(cc);
    const secretKey = SOURCE_KEYS[source];
    if (!baseUrl || !secretKey) {
        throw new Error('no direct model endpoint for this source');
    }
    const apiKey = await findSecret(secretKey);
    if (!apiKey) {
        throw new Error('API key not readable by the client (allowKeysExposure is off)');
    }
    const response = await fetch(`${baseUrl}/models`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    });
    const json = await response.json().catch(() => null);
    const ids = parseModelIds(json);
    if (!response.ok || ids.length === 0) {
        throw new Error(json?.error?.message || response.statusText || 'empty');
    }
    return ids;
}

// ---------------------------------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------------------------------

/** @type {typeof defaultSettings} */
let settings = null;
/** Translations run sequentially so rapid events never hammer the backend in parallel. */
let queue = Promise.resolve();
/** Message ids with a translation currently in flight. */
const inFlight = new Set();
/** Collapsed "below" views (session only), keyed by chat id + message id. */
const collapsed = new Set();
let translateChatRunning = false;
let chatObserver = null;

// ---------------------------------------------------------------------------------------------------------------------
// Settings helpers
// ---------------------------------------------------------------------------------------------------------------------

function getSettings() {
    if (!extension_settings[MODULE] || typeof extension_settings[MODULE] !== 'object') {
        extension_settings[MODULE] = structuredClone(defaultSettings);
    }
    for (const key of Object.keys(defaultSettings)) {
        if (!Object.hasOwn(extension_settings[MODULE], key)) {
            extension_settings[MODULE][key] = defaultSettings[key];
        }
    }
    return extension_settings[MODULE];
}

function shouldTranslate(types) {
    return types.includes(settings.auto_mode);
}

function targetLanguageFor(message) {
    return message.is_user ? settings.internal_language : settings.target_language;
}

function getModelLabel() {
    if (settings.backend === BACKEND.CUSTOM) {
        return settings.custom_model.trim() || 'custom';
    }
    if (settings.backend === BACKEND.SOURCE) {
        return resolveSourceConfig().label;
    }
    return String(getContext().mainApi ?? 'SillyTavern');
}

// ---------------------------------------------------------------------------------------------------------------------
// Prompt building
// ---------------------------------------------------------------------------------------------------------------------

/** Small, fast, non-cryptographic hash (cyrb53) used only for cache invalidation. */
function hashText(str) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Previous chat lines, sent along so the model can resolve pronouns, forms of address and terminology. */
function buildContext(messageId) {
    const count = Number(settings.context_messages) || 0;
    if (count <= 0 || messageId == null) {
        return '';
    }

    const { chat, name1, name2 } = getContext();
    const lines = [];

    for (let i = Math.max(0, messageId - count); i < messageId; i++) {
        const m = chat[i];
        if (!m || m.is_system || typeof m.mes !== 'string' || !m.mes.trim()) {
            continue;
        }
        let text = substituteParams(m.mes, { name2Override: m.name });
        text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '[image]').trim();
        if (text.length > CONTEXT_MAX_CHARS) {
            text = `${text.slice(0, CONTEXT_MAX_CHARS)} […]`;
        }
        const speaker = m.is_user ? name1 : (m.name || name2);
        lines.push(`${speaker}: ${text}`);
    }

    return lines.length ? `[CONTEXT]\n${lines.join('\n\n')}\n[/CONTEXT]` : '';
}

function buildSystemPrompt(language, speaker) {
    const template = String(settings.custom_prompt || '').trim() || DEFAULT_PROMPT;
    return template
        .replaceAll('{{lang}}', language)
        .replaceAll('{{speaker}}', speaker === 'user' ? 'the user' : 'the character');
}

function buildUserPrompt(text, messageId) {
    const context = buildContext(messageId);
    return `${context ? `${context}\n\n` : ''}[TEXT]\n${text}\n[/TEXT]`;
}

/** Removes artifacts models like to add around translations (labels, delimiters, wrapping quotes/fences). */
function cleanTranslation(raw, source) {
    let out = String(raw ?? '').trim();

    const delimited = out.match(/\[TEXT\]\s*([\s\S]*?)\s*\[\/TEXT\]/i);
    if (delimited) {
        out = delimited[1].trim();
    }

    out = out.replace(/^(?:translation|übersetzung|traduction|traducción|traduzione)\s*[:：-]\s*/i, '').trim();

    const sourceTrimmed = String(source ?? '').trim();
    if (out.length > 2 && out.startsWith('"') && out.endsWith('"') && !(sourceTrimmed.startsWith('"') && sourceTrimmed.endsWith('"'))) {
        out = out.slice(1, -1).trim();
    }

    const fence = out.match(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/);
    if (fence && !source.includes('```')) {
        out = fence[1].trim();
    }

    return out.replace(/^\n+|\n+$/g, '');
}

// ---------------------------------------------------------------------------------------------------------------------
// Backends
// ---------------------------------------------------------------------------------------------------------------------

function maxTokens() {
    const n = Number(settings.max_tokens);
    return Number.isFinite(n) && n > 0 ? Math.min(n, 16384) : 1024;
}

async function callSillyTavern(systemPrompt, userPrompt) {
    const result = await generateRaw({
        prompt: userPrompt,
        systemPrompt,
        responseLength: maxTokens(),
    });
    if (typeof result !== 'string') {
        throw new Error('SillyTavern API returned an unexpected response');
    }
    return result;
}

/**
 * Sends a chat completion request through SillyTavern's server, which attaches the API key
 * stored for the given `chat_completion_source` and forwards it to the provider.
 * @param {object} body Request body for `/api/backends/chat-completions/generate`
 * @returns {Promise<string>} The assistant message content
 */
async function proxyChatCompletion(body) {
    const response = await fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ ...body, stream: false }),
    });

    let data = null;
    try {
        data = await response.json();
    } catch {
        // ignore – handled below
    }

    if (!response.ok) {
        const message = data?.error?.message || (typeof data?.error === 'string' ? data.error : null) || response.statusText || `HTTP ${response.status}`;
        throw new Error(String(message));
    }

    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) {
        throw new Error(translate('The endpoint returned an empty response'));
    }
    return text;
}

function proxyMessages(systemPrompt, userPrompt) {
    return [
        { role: 'system', content: substituteParams(systemPrompt) },
        { role: 'user', content: userPrompt },
    ];
}

async function callCustomEndpoint(systemPrompt, userPrompt) {
    const url = String(settings.custom_url || '').trim().replace(/\/+$/, '');
    const model = String(settings.custom_model || '').trim();
    if (!url) {
        throw new Error(translate('Custom endpoint URL is not set'));
    }
    if (!model) {
        throw new Error(translate('Custom endpoint model is not set'));
    }
    if (!secret_state[SECRET_KEYS.CUSTOM]) {
        throw new Error(translate("No API key saved for 'Custom (OpenAI-compatible)' — use the key button"));
    }

    return await proxyChatCompletion({
        chat_completion_source: SOURCE.CUSTOM,
        custom_url: url,
        model,
        messages: proxyMessages(systemPrompt, userPrompt),
        max_tokens: maxTokens(),
        temperature: Number(settings.temperature) || 0.3,
    });
}

/** Uses one of the chat completion sources configured in SillyTavern (optionally taken from a connection profile). */
async function callConfiguredSource(systemPrompt, userPrompt) {
    const { source, model, url } = resolveSourceConfig();

    if (!source) {
        throw new Error(translate('No chat completion source selected'));
    }
    if (!model) {
        throw new Error(translate('Model name is not set'));
    }
    if (UNSUPPORTED_SOURCES.has(source)) {
        throw new Error(translate('This chat completion source is not supported for translations'));
    }
    if (source === SOURCE.CUSTOM && !url) {
        throw new Error(translate('Custom endpoint URL is not set'));
    }
    const secretKey = SOURCE_KEYS[source];
    if (secretKey && !KEYLESS_SOURCES.has(source) && !secret_state[secretKey]) {
        throw new Error(translate('No API key saved in SillyTavern for this source — use the key button'));
    }

    const body = {
        chat_completion_source: source,
        model,
        messages: proxyMessages(systemPrompt, userPrompt),
        max_tokens: maxTokens(),
        temperature: Number(settings.temperature) || 0.3,
        ...sourcePassthrough(),
    };
    if (source === SOURCE.CUSTOM) {
        body.custom_url = url;
    }

    return await proxyChatCompletion(body);
}

/**
 * Translates a single text.
 * @param {string} text Text to translate
 * @param {string} language Target language (free text, may include style hints)
 * @param {{messageId?: number|null, speaker?: 'user'|'character'}} options
 * @returns {Promise<string>} Translation
 */
async function translateText(text, language, { messageId = null, speaker = 'character' } = {}) {
    if (!text || !String(text).trim()) {
        return '';
    }

    const systemPrompt = buildSystemPrompt(language, speaker);
    const userPrompt = buildUserPrompt(String(text), messageId);

    let raw;
    switch (settings.backend) {
        case BACKEND.CUSTOM:
            raw = await callCustomEndpoint(systemPrompt, userPrompt);
            break;
        case BACKEND.SOURCE:
            raw = await callConfiguredSource(systemPrompt, userPrompt);
            break;
        default:
            raw = await callSillyTavern(systemPrompt, userPrompt);
            break;
    }

    const result = cleanTranslation(raw, text);
    if (!result) {
        throw new Error(translate('Model returned an empty translation'));
    }
    return result;
}

function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => { });
    return run;
}

// ---------------------------------------------------------------------------------------------------------------------
// Cache handling
// ---------------------------------------------------------------------------------------------------------------------

/** The text a translation was made from: what the user wrote for user messages, otherwise the message text. */
function getSourceText(message) {
    if (message.is_user && typeof message.extra?.display_text === 'string') {
        return message.extra.display_text;
    }
    return message.mes ?? '';
}

function isTranslationValid(message) {
    const t = message?.extra?.ai_translate;
    if (!t || typeof t.text !== 'string' || !t.hash) {
        return false;
    }
    if (t.lang !== targetLanguageFor(message)) {
        return false;
    }
    if (t.hash !== hashText(getSourceText(message))) {
        return false;
    }
    // For user messages the translation replaces `mes`; if the user edited it, the cache is stale.
    if (message.is_user && message.mes !== t.text) {
        return false;
    }
    return true;
}

function isGeneratingSwipe(messageId) {
    return $(`#chat .mes[mesid="${messageId}"] .mes_text`).text() === '...';
}

function ensureExtra(message) {
    if (typeof message.extra !== 'object' || message.extra === null) {
        message.extra = {};
    }
    return message.extra;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------------------------------

const BELOW_VIEW_HTML = `
<div class="ai_translate_box">
    <div class="ai_translate_header" title="Toggle translation">
        <i class="fa-solid fa-robot"></i>
        <i class="fa-solid fa-chevron-down ai_translate_chevron"></i>
        <span class="ai_translate_label"></span>
    </div>
    <div class="ai_translate_text"></div>
</div>`;

function collapseKey(messageId) {
    return `${getContext().chatId ?? 'global'}:${messageId}`;
}

function findMes(messageId) {
    return $(`#chat .mes[mesid="${Number(messageId)}"]`);
}

function insertBelowView($mes, $box) {
    const $text = $mes.find('.mes_block .mes_text');
    if ($text.length) {
        $text.after($box);
    } else {
        $mes.find('.mes_block').append($box);
    }
}

/**
 * Idempotently renders the "below the original" view for a message from the cache.
 * Removes the box if there is no valid cached translation.
 */
function renderBelowView(messageId) {
    messageId = Number(messageId);
    const $mes = findMes(messageId);
    if (!$mes.length) {
        return;
    }

    const message = getContext().chat[messageId];
    const $box = $mes.find('.ai_translate_box');
    const showable = message && !message.is_system
        && settings && settings.display_mode === DISPLAY_MODE.BELOW
        && (!message.is_user || settings.show_outgoing)
        && isTranslationValid(message);

    if (!showable) {
        $box.remove();
        return;
    }

    const t = message.extra.ai_translate;
    let $view = $box;
    if (!$view.length) {
        $view = $(BELOW_VIEW_HTML);
        insertBelowView($mes, $view);
    }

    $view.removeClass('ai_translate_loading');
    $view.toggleClass('ai_translate_collapsed', collapsed.has(collapseKey(messageId)));
    // "→" marks a translation that was sent to the AI (outgoing), "·" one shown for reading (incoming).
    $view.find('.ai_translate_label').text(`AI ${message.is_user ? '→' : '·'} ${t.lang}${t.model ? ` · ${t.model}` : ''}`);
    $view.find('.ai_translate_text').html(messageFormatting(t.text, message.name, false, message.is_user, messageId));
}

function showLoading(messageId) {
    messageId = Number(messageId);
    if (!settings || settings.display_mode !== DISPLAY_MODE.BELOW) {
        return;
    }
    const message = getContext().chat[messageId];
    if (!message || message.is_user) {
        return;
    }
    const $mes = findMes(messageId);
    if (!$mes.length) {
        return;
    }
    let $box = $mes.find('.ai_translate_box');
    if (!$box.length) {
        $box = $(BELOW_VIEW_HTML);
        insertBelowView($mes, $box);
    }
    $box.addClass('ai_translate_loading');
    $box.removeClass('ai_translate_collapsed');
    $box.find('.ai_translate_label').text(translate('Translating…'));
    $box.find('.ai_translate_text').html('<i class="fa-solid fa-circle-notch fa-spin"></i>');
}

/** Applies the cached translation to the message display according to the display mode. */
function renderTranslation(messageId) {
    messageId = Number(messageId);
    const message = getContext().chat[messageId];
    if (!message) {
        return;
    }

    if (message.is_user) {
        // Outgoing translations use ST's native display_text (original shown, translation sent to the AI);
        // the "below" view optionally makes the sent translation visible.
        updateMessageBlock(messageId, message);
        renderBelowView(messageId);
        return;
    }

    const t = message.extra?.ai_translate;
    const valid = isTranslationValid(message);

    if (settings.display_mode === DISPLAY_MODE.REPLACE) {
        if (valid) {
            message.extra.display_text = t.text;
            t.ownsDisplay = true;
            updateMessageBlock(messageId, message);
        } else if (t?.ownsDisplay) {
            delete message.extra.display_text;
            delete t.ownsDisplay;
            updateMessageBlock(messageId, message);
        }
        findMes(messageId).find('.ai_translate_box').remove();
        return;
    }

    // BELOW mode: release display_text that we may own from an earlier "replace" phase.
    if (t?.ownsDisplay) {
        delete message.extra.display_text;
        delete t.ownsDisplay;
        updateMessageBlock(messageId, message);
    }
    renderBelowView(messageId);
}

/** Adds the per-message button and the cached "below" view to a freshly rendered message element. */
function decorateMes(element) {
    const messageId = Number($(element).attr('mesid'));
    if (!Number.isInteger(messageId)) {
        return;
    }
    const message = getContext().chat[messageId];
    if (!message || message.is_system) {
        return;
    }

    const $buttons = $(element).find('.extraMesButtons');
    if ($buttons.length && !$buttons.find('.mes_ai_translate').length) {
        $buttons.append(`<div title="${translate('AI translate (Shift+click to re-translate)')}" class="mes_button mes_ai_translate fa-solid fa-robot"></div>`);
    }

    renderBelowView(messageId);
}

function observeChatDom() {
    const chatElement = document.getElementById('chat');
    if (!chatElement) {
        return;
    }
    chatObserver?.disconnect();
    chatObserver = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            for (const node of mutation.addedNodes) {
                if (!(node instanceof Element)) {
                    continue;
                }
                if (node.matches('.mes')) {
                    decorateMes(node);
                } else {
                    node.querySelectorAll('.mes').forEach(decorateMes);
                }
            }
        }
    });
    chatObserver.observe(chatElement, { childList: true });
    $('#chat .mes').each((_, el) => decorateMes(el));
}

// ---------------------------------------------------------------------------------------------------------------------
// Translation of messages
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Translates (or re-translates) a message and caches the result.
 * @param {number|string} messageId
 * @param {{force?: boolean}} options
 * @returns {Promise<boolean>} whether a translation is now cached for the message
 */
async function translateMessage(messageId, { force = false } = {}) {
    messageId = Number(messageId);
    const context = getContext();
    const message = context.chat[messageId];

    if (!message || message.is_system || inFlight.has(messageId)) {
        return false;
    }
    if (isGeneratingSwipe(messageId)) {
        return false;
    }
    if (!force && isTranslationValid(message)) {
        renderTranslation(messageId);
        return true;
    }

    const extra = ensureExtra(message);
    const isUser = Boolean(message.is_user);
    const language = targetLanguageFor(message);
    const original = String(getSourceText(message) ?? '');
    const source = isUser ? original : substituteParams(original, { name2Override: message.name });

    if (!source.trim()) {
        return false;
    }

    inFlight.add(messageId);
    showLoading(messageId);

    try {
        const text = await enqueue(() => translateText(source, language, {
            messageId,
            speaker: isUser ? 'user' : 'character',
        }));

        extra.ai_translate = {
            text,
            lang: language,
            hash: hashText(getSourceText(message)),
            backend: settings.backend,
            model: getModelLabel(),
            ts: Date.now(),
        };

        if (isUser) {
            // Keep what the user wrote visible, send the translation to the AI.
            extra.display_text = original;
            message.mes = text;
        }

        renderTranslation(messageId);

        if (!isUser && settings.translate_reasoning && message.extra?.reasoning) {
            await translateReasoning(messageId);
        }

        saveChatDebounced();
        return true;
    } catch (error) {
        console.error(LOG_PREFIX, 'Failed to translate message', messageId, error);
        renderBelowView(messageId);
        toastr.error(String(error?.message ?? error), 'AI Translate');
        return false;
    } finally {
        inFlight.delete(messageId);
    }
}

/** Translates the reasoning / "thoughts" block of a message (shown natively via reasoning_display_text). */
async function translateReasoning(messageId, { force = false } = {}) {
    messageId = Number(messageId);
    const message = getContext().chat[messageId];
    const reasoning = message?.extra?.reasoning;

    if (!settings.translate_reasoning || typeof reasoning !== 'string' || !reasoning.trim() || isGeneratingSwipe(messageId)) {
        return false;
    }

    const extra = ensureExtra(message);
    const reasoningHash = hashText(reasoning);
    if (!force && extra.reasoning_display_text && extra.ai_translate?.reasoningHash === reasoningHash) {
        return true;
    }

    try {
        const text = await enqueue(() => translateText(substituteParams(reasoning, { name2Override: message.name }), settings.target_language, { messageId }));
        if (typeof extra.ai_translate !== 'object' || extra.ai_translate === null) {
            extra.ai_translate = {};
        }
        extra.ai_translate.reasoningHash = reasoningHash;
        extra.reasoning_display_text = text;
        updateReasoningUI(messageId);
        saveChatDebounced();
        return true;
    } catch (error) {
        console.error(LOG_PREFIX, 'Failed to translate reasoning', messageId, error);
        toastr.error(String(error?.message ?? error), 'AI Translate');
        return false;
    }
}

/** Removes the cached translation of a message and restores the original display. */
async function removeTranslation(messageId, { save = true } = {}) {
    messageId = Number(messageId);
    const message = getContext().chat[messageId];
    const t = message?.extra?.ai_translate;
    if (!message || !t) {
        return;
    }

    const extra = message.extra;
    if (message.is_user) {
        const original = typeof extra.display_text === 'string' ? extra.display_text : null;
        if (original !== null && message.mes === t.text) {
            message.mes = original;
        }
        delete extra.display_text;
    } else if (t.ownsDisplay) {
        delete extra.display_text;
    }

    if (t.reasoningHash) {
        delete extra.reasoning_display_text;
        updateReasoningUI(messageId);
    }

    delete extra.ai_translate;
    findMes(messageId).find('.ai_translate_box').remove();
    updateMessageBlock(messageId, message);

    if (save) {
        saveChatDebounced();
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Bulk actions
// ---------------------------------------------------------------------------------------------------------------------

async function onTranslateChatClick() {
    if (translateChatRunning) {
        toastr.warning(translate('Already translating — please wait'), 'AI Translate');
        return;
    }

    const context = getContext();
    const includeUserMessages = shouldTranslate([AUTO_MODE.INPUTS, AUTO_MODE.BOTH]);
    const ids = [];

    for (let i = 0; i < context.chat.length; i++) {
        const m = context.chat[i];
        if (!m || m.is_system) {
            continue;
        }
        if (m.is_user && !includeUserMessages) {
            continue;
        }
        if (!String(getSourceText(m) ?? '').trim()) {
            continue;
        }
        if (isTranslationValid(m)) {
            continue;
        }
        ids.push(i);
    }

    if (ids.length === 0) {
        toastr.info(translate('No messages need a translation'), 'AI Translate');
        return;
    }

    let cancelled = false;
    translateChatRunning = true;
    const handle = context.loader.show({
        blocking: true,
        message: `${translate('Translating chat messages, please wait…')} (${ids.length})`,
        toastMode: 'stoppable',
        onStop: () => {
            cancelled = true;
        },
    });

    let done = 0;
    try {
        for (const id of ids) {
            if (cancelled) {
                break;
            }
            if (await translateMessage(id)) {
                done++;
            }
        }
        await context.saveChat();
    } finally {
        translateChatRunning = false;
        await handle.hide();
    }

    if (cancelled) {
        toastr.warning(`${translate('Translation cancelled')} (${done}/${ids.length})`, 'AI Translate');
    } else {
        toastr.success(`${translate('Translated')} ${done}/${ids.length}`, 'AI Translate');
    }
}

async function onClearClick() {
    const html = await renderExtensionTemplateAsync(EXT_PATH, 'clearConfirm');
    const confirmed = await callGenericPopup(html, POPUP_TYPE.CONFIRM);
    if (!confirmed) {
        return;
    }

    const context = getContext();
    for (let i = 0; i < context.chat.length; i++) {
        await removeTranslation(i, { save: false });
    }
    await context.saveChat();
    await reloadCurrentChat();
}

async function onTranslateInputClick() {
    const textarea = document.getElementById('send_textarea');
    if (!(textarea instanceof HTMLTextAreaElement) || !textarea.value.trim()) {
        toastr.warning(translate('Enter a message first'), 'AI Translate');
        return;
    }

    const toast = toastr.info(translate('Translating…'), 'AI Translate', { timeOut: 0 });
    try {
        const translated = await enqueue(() => translateText(textarea.value, settings.internal_language, {
            messageId: getContext().chat.length,
            speaker: 'user',
        }));
        textarea.value = translated;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
    } catch (error) {
        console.error(LOG_PREFIX, error);
        toastr.error(String(error?.message ?? error), 'AI Translate');
    } finally {
        toastr.clear(toast);
    }
}

async function onTestConnection() {
    const toast = toastr.info(translate('Testing connection…'), 'AI Translate', { timeOut: 0 });
    const started = performance.now();
    try {
        const result = await translateText('Hello! This is a short test sentence.', settings.target_language, {});
        const elapsed = Math.round(performance.now() - started);
        toastr.clear(toast);
        toastr.success(`${translate('Success')} (${elapsed} ms): ${result.slice(0, 120)}`, getModelLabel());
    } catch (error) {
        console.error(LOG_PREFIX, 'Connection test failed', error);
        toastr.clear(toast);
        toastr.error(String(error?.message ?? error), 'AI Translate');
    }
}

async function applyDisplayModeChange() {
    const context = getContext();
    let changed = false;

    for (const m of context.chat) {
        const t = m?.extra?.ai_translate;
        if (!t || !m || m.is_user) {
            continue;
        }
        if (settings.display_mode === DISPLAY_MODE.REPLACE) {
            if (isTranslationValid(m)) {
                m.extra.display_text = t.text;
                t.ownsDisplay = true;
                changed = true;
            }
        } else if (t.ownsDisplay) {
            delete m.extra.display_text;
            delete t.ownsDisplay;
            changed = true;
        }
    }

    if (changed) {
        await context.saveChat();
    }
    await reloadCurrentChat();
}

// ---------------------------------------------------------------------------------------------------------------------
// Event handlers
// ---------------------------------------------------------------------------------------------------------------------

function handleError(error) {
    console.error(LOG_PREFIX, error);
    toastr.error(String(error?.message ?? error), 'AI Translate');
}

async function onCharacterMessageRendered(messageId) {
    if (!settings.enabled || !shouldTranslate([AUTO_MODE.RESPONSES, AUTO_MODE.BOTH])) {
        return;
    }
    const message = getContext().chat[messageId];
    if (!message || message.is_user || isTranslationValid(message)) {
        return;
    }
    // Not awaited: SillyTavern awaits this event, and the translation must not delay the end of generation.
    translateMessage(messageId).catch(handleError);
}

async function onUserMessageRendered(messageId) {
    if (!settings.enabled || !shouldTranslate([AUTO_MODE.INPUTS, AUTO_MODE.BOTH])) {
        return;
    }
    const message = getContext().chat[messageId];
    if (!message?.is_user || isTranslationValid(message)) {
        return;
    }
    // USER_MESSAGE_RENDERED is awaited by SillyTavern: the translation MUST land before generation starts.
    await translateMessage(messageId);
}

function onMessageSwiped(messageId) {
    const message = getContext().chat[messageId];
    if (!message) {
        return;
    }

    // `extra` is shared between swipes, so a cached translation from another swipe is stale now.
    if (message.extra?.ai_translate && !isTranslationValid(message)) {
        if (message.extra.ai_translate.ownsDisplay) {
            delete message.extra.display_text;
        }
        delete message.extra.ai_translate;
        findMes(messageId).find('.ai_translate_box').remove();
        updateMessageBlock(Number(messageId), message);
    }

    if (!settings.enabled || message.is_user || !shouldTranslate([AUTO_MODE.RESPONSES, AUTO_MODE.BOTH])) {
        return;
    }
    translateMessage(messageId).catch(handleError);
}

function onMessageUpdated(messageId) {
    const message = getContext().chat[messageId];
    if (!message?.extra?.ai_translate || isTranslationValid(message)) {
        return;
    }

    const autoRetranslate = settings.enabled && !message.is_user && shouldTranslate([AUTO_MODE.RESPONSES, AUTO_MODE.BOTH]);
    if (autoRetranslate) {
        translateMessage(messageId, { force: true }).catch(handleError);
    } else {
        removeTranslation(messageId).catch(handleError);
    }
}

function onReasoningEdited(messageId) {
    const message = getContext().chat[messageId];
    if (!message?.extra?.ai_translate?.reasoningHash) {
        return;
    }
    const autoRetranslate = settings.enabled && settings.translate_reasoning && !message.is_user && shouldTranslate([AUTO_MODE.RESPONSES, AUTO_MODE.BOTH]);
    if (autoRetranslate) {
        translateReasoning(messageId, { force: true }).catch(handleError);
    } else {
        delete message.extra.ai_translate.reasoningHash;
        delete message.extra.reasoning_display_text;
        updateReasoningUI(Number(messageId));
        saveChatDebounced();
    }
}

function onReasoningDeleted(messageId) {
    const message = getContext().chat[messageId];
    if (!message?.extra?.ai_translate?.reasoningHash) {
        return;
    }
    delete message.extra.ai_translate.reasoningHash;
    delete message.extra.reasoning_display_text;
    saveChatDebounced();
}

async function onImpersonateReady(text) {
    if (!settings.enabled || !shouldTranslate([AUTO_MODE.RESPONSES, AUTO_MODE.BOTH]) || !text?.trim()) {
        return;
    }
    try {
        const translated = await enqueue(() => translateText(text, settings.target_language, {
            messageId: getContext().chat.length,
        }));
        const textarea = document.getElementById('send_textarea');
        if (textarea instanceof HTMLTextAreaElement) {
            textarea.value = translated;
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
        }
    } catch (error) {
        console.error(LOG_PREFIX, error);
        toastr.error(String(error?.message ?? error), 'AI Translate');
    }
}

async function onMesButtonClick(event) {
    const messageId = Number($(this).closest('.mes').attr('mesid'));
    const message = getContext().chat[messageId];
    if (!message) {
        return;
    }

    const force = Boolean(event.shiftKey);
    const cached = message.extra?.ai_translate;

    if (cached && !isTranslationValid(message)) {
        // Stale cache (edited message) – drop it first so we translate the current text.
        await removeTranslation(messageId);
    } else if (cached && !force) {
        await removeTranslation(messageId);
        return;
    }

    const ok = await translateMessage(messageId, { force });
    if (ok && !message.is_user && settings.translate_reasoning && message.extra?.reasoning) {
        await translateReasoning(messageId, { force });
    }
}

function onBelowHeaderClick() {
    const messageId = Number($(this).closest('.mes').attr('mesid'));
    const key = collapseKey(messageId);
    if (collapsed.has(key)) {
        collapsed.delete(key);
    } else {
        collapsed.add(key);
    }
    $(this).closest('.ai_translate_box').toggleClass('ai_translate_collapsed');
}

// ---------------------------------------------------------------------------------------------------------------------
// Settings UI
// ---------------------------------------------------------------------------------------------------------------------

function updateKeyButton() {
    $('#ai_translate_key_button').toggleClass('success', Boolean(secret_state[SECRET_KEYS.CUSTOM]));
    updateSourceKeyUi();
}

// --- "Configured SillyTavern endpoint" (source / profile) UI ---

function populateProfileSelect() {
    const $select = $('#ai_translate_source_profile');
    const current = String(settings.source_profile_id ?? '');
    const profiles = getChatProfiles();
    const options = [`<option value="" data-i18n="(manual – choose source and model below)">(manual – choose source and model below)</option>`];
    for (const p of profiles) {
        const label = `${p.name ?? p.id} — ${translate(SOURCE_LABELS[p.api] ?? p.api)}${p.model ? ` · ${p.model}` : ''}`;
        options.push(`<option value="${String(p.id).replace(/"/g, '&quot;')}">${label.replace(/</g, '&lt;')}</option>`);
    }
    $select.html(options.join(''));
    $select.val(current);
    if (current && !profiles.some((p) => p.id === current)) {
        // Profile was deleted – fall back to manual mode but keep the last known values.
        settings.source_profile_id = '';
        $select.val('');
        saveSettingsDebounced();
    }
    $select.find('option[data-i18n]').each(function () {
        $(this).text(translate($(this).attr('data-i18n')));
    });
    if (profiles.length === 0) {
        $select.prop('disabled', true).attr('title', translate('No chat completion profiles found – create one in the Connection Manager'));
    } else {
        $select.prop('disabled', false).removeAttr('title');
    }
}

function populateSourceSelect() {
    const $select = $('#ai_translate_source');
    const current = String(settings.source ?? '');
    const options = ['<option value="">—</option>'];
    for (const s of SELECTABLE_SOURCES) {
        options.push(`<option value="${s}">${translate(SOURCE_LABELS[s] ?? s)}</option>`);
    }
    $select.html(options.join(''));
    $select.val(SELECTABLE_SOURCES.includes(current) ? current : '');
}

/** Writes the effective source configuration into the manual inputs (profile values when a profile is selected). */
function syncSourceInputs() {
    const cfg = resolveSourceConfig();
    const hasProfile = cfg.profile !== null;
    $('#ai_translate_source').val(SELECTABLE_SOURCES.includes(cfg.source) ? cfg.source : '');
    $('#ai_translate_source_model').val(cfg.model);
    $('#ai_translate_source_url').val(cfg.url);
    $('#ai_translate_source, #ai_translate_source_model, #ai_translate_source_url').prop('disabled', hasProfile)
        .toggleClass('ai_translate_disabled', hasProfile);
    $('#ai_translate_source_url_block').toggle(cfg.source === SOURCE.CUSTOM);
    offerModels(cfg.source);
    updateSourceKeyUi();
}

function updateSourceKeyUi() {
    const $button = $('#ai_translate_source_key_button');
    const $state = $('#ai_translate_source_key_state');
    if (!$button.length) {
        return;
    }
    const { source } = resolveSourceConfig();
    const key = SOURCE_KEYS[source];
    const keyless = KEYLESS_SOURCES.has(source);
    $button.toggle(!!key).data('key', key || null).toggleClass('success', Boolean(key && secret_state[key]));
    if (!source || !key) {
        $state.text('');
    } else if (keyless && !secret_state[key]) {
        $state.text(translate('No API key required for this source'));
    } else if (secret_state[key]) {
        $state.text(translate('API key for this source: set'));
    } else {
        $state.text(translate('API key for this source: not set'));
    }
}

/**
 * Loads the model list of the selected source. Order: SillyTavern's /status route (dynamic
 * sources) → server plugin → direct provider call (only if the key is readable) → SillyTavern's
 * static list. Returns the ids and where they came from.
 * @param {{silent?: boolean}} options `silent` suppresses toasts (automatic fetch after a source change)
 * @returns {Promise<{ids: string[], origin: 'live'|'static'|'none', pluginMissing?: boolean}>}
 */
async function fetchSourceModels({ silent = false } = {}) {
    const { source, url } = resolveSourceConfig();
    if (!source) {
        if (!silent) {
            toastr.warning(translate('No chat completion source selected'), 'AI Translate');
        }
        return { ids: [], origin: 'none' };
    }

    const toast = silent ? null : toastr.info(translate('Loading model list…'), 'AI Translate', { timeOut: 0 });
    let ids = [];
    let origin = 'none';
    let pluginMissing = false;
    /** @type {Error[]} */
    const errors = [];

    const attempts = LIVE_LIST_PLUGIN_SOURCES.has(source)
        ? [fetchModelsViaPlugin, fetchModelsDirect]
        : [() => fetchModelsViaStatus(source, url)];

    for (const attempt of attempts) {
        try {
            ids = await attempt(source);
            origin = 'live';
            break;
        } catch (error) {
            if (error?.pluginMissing) {
                pluginMissing = true;
            }
            errors.push(error);
        }
    }

    if (!ids.length) {
        ids = getStaticModelOptions(source);
        origin = ids.length ? 'static' : 'none';
    }

    if (ids.length) {
        fillModelDatalist(ids);
    }
    if (toast) {
        toastr.clear(toast);
    }

    const title = translate(SOURCE_LABELS[source] ?? source);
    if (!silent) {
        if (origin === 'live') {
            toastr.success(`${ids.length} ${translate('models')} (${translate('live from provider')})`, title);
        } else if (origin === 'static') {
            toastr.info(`${ids.length} ${translate('models')} (${translate('static list')})`, title);
            if (pluginMissing) {
                toastr.info(translate('For the live model list: install the server plugin "ai-translate-models" (see README)'), title, { timeOut: 10000 });
            } else if (errors.some((e) => /no api key/i.test(String(e?.message)))) {
                toastr.warning(translate('No API key saved in SillyTavern for this source — use the key button'), title);
            } else {
                // The most informative failure is the first one that is not a mere "path unavailable" error.
                const meaningful = errors.find((e) => !/not readable by the client|no direct model endpoint/i.test(String(e?.message)));
                if (meaningful) {
                    toastr.warning(String(meaningful.message).slice(0, 160), title);
                }
            }
        } else {
            toastr.warning(translate('Could not load the model list – enter the model name manually'), 'AI Translate');
        }
    }
    if (origin === 'none') {
        console.warn(LOG_PREFIX, 'Could not load model list', errors);
    }

    return { ids, origin, pluginMissing };
}

function updateVisibility() {
    $('#ai_translate_custom_settings').toggle(settings.backend === BACKEND.CUSTOM);
    $('#ai_translate_source_settings').toggle(settings.backend === BACKEND.SOURCE);
    $('#ai_translate_wand_buttons').toggle(settings.enabled);
    document.body.toggleAttribute('data-ai-translate-enabled', settings.enabled);
    updateKeyButton();
}

function bindRange(sliderSelector, numberSelector, onValue) {
    $(sliderSelector).on('input', function () {
        const value = Number(this.value);
        $(numberSelector).val(value);
        onValue(value);
    });
    $(numberSelector).on('input', function () {
        const $slider = $(sliderSelector);
        const min = Number($slider.attr('min'));
        const max = Number($slider.attr('max'));
        const value = Math.min(max, Math.max(min, Number(this.value) || min));
        $slider.val(value);
        onValue(value);
    });
}

function loadSettingsToUi() {
    $('#ai_translate_enabled').prop('checked', settings.enabled);
    $('#ai_translate_backend').val(settings.backend);
    $('#ai_translate_custom_url').val(settings.custom_url);
    $('#ai_translate_custom_model').val(settings.custom_model);
    populateProfileSelect();
    populateSourceSelect();
    syncSourceInputs();
    $('#ai_translate_auto_mode').val(settings.auto_mode);
    $('#ai_translate_target_language').val(settings.target_language);
    $('#ai_translate_internal_language').val(settings.internal_language);
    $('#ai_translate_display_mode').val(settings.display_mode);
    $('#ai_translate_show_outgoing').prop('checked', settings.show_outgoing);
    $('#ai_translate_context_messages').val(settings.context_messages);
    $('#ai_translate_context_messages_value').val(settings.context_messages);
    $('#ai_translate_temperature').val(settings.temperature);
    $('#ai_translate_temperature_value').val(settings.temperature);
    $('#ai_translate_max_tokens').val(settings.max_tokens);
    $('#ai_translate_reasoning').prop('checked', settings.translate_reasoning);
    $('#ai_translate_prompt').val(settings.custom_prompt);
    $('#ai_translate_prompt').attr('placeholder', translate("Leave empty to use the default prompt. Placeholders: {{lang}}, {{speaker}}, {{user}}, {{char}}"));
    updateVisibility();
}

function wireSettingsUi() {
    $('#ai_translate_enabled').on('input', function () {
        settings.enabled = this.checked;
        saveSettingsDebounced();
        updateVisibility();
    });
    $('#ai_translate_backend').on('change', function () {
        settings.backend = this.value;
        saveSettingsDebounced();
        if (settings.backend === BACKEND.SOURCE) {
            populateProfileSelect();
        }
        updateVisibility();
    });
    // --- configured SillyTavern endpoint ---
    $('#ai_translate_source_profile')
        .on('focus', () => {
            // Profiles may have been created, edited or deleted in the Connection Manager meanwhile.
            populateProfileSelect();
            syncSourceInputs();
        })
        .on('change', function () {
            settings.source_profile_id = this.value;
            // Keep the profile's values as a fallback in case the profile gets deleted later.
            const cfg = resolveSourceConfig();
            settings.source = cfg.source;
            settings.source_model = cfg.model;
            settings.source_url = cfg.url;
            saveSettingsDebounced();
            syncSourceInputs();
        });
    $('#ai_translate_source').on('change', function () {
        settings.source = this.value;
        settings.source_profile_id = '';
        // Default to what SillyTavern has saved for this source (model + custom URL).
        settings.source_model = getSTModelForSource(settings.source);
        settings.source_url = settings.source === SOURCE.CUSTOM
            ? String(getContext()?.chatCompletionSettings?.custom_url ?? '').trim()
            : '';
        saveSettingsDebounced();
        populateProfileSelect();
        syncSourceInputs();
    });
    $('#ai_translate_source_model').on('input', function () {
        settings.source_model = this.value;
        saveSettingsDebounced();
    });
    $('#ai_translate_source_url').on('input', function () {
        settings.source_url = this.value;
        saveSettingsDebounced();
    });
    $('#ai_translate_source_models_refresh').on('click', () => fetchSourceModels());
    $('#ai_translate_custom_url').on('input', function () {
        settings.custom_url = this.value;
        saveSettingsDebounced();
    });
    $('#ai_translate_custom_model').on('input', function () {
        settings.custom_model = this.value;
        saveSettingsDebounced();
    });
    $('#ai_translate_auto_mode').on('change', function () {
        settings.auto_mode = this.value;
        saveSettingsDebounced();
    });
    $('#ai_translate_target_language').on('input', function () {
        settings.target_language = this.value.trim();
        saveSettingsDebounced();
    });
    $('#ai_translate_internal_language').on('input', function () {
        settings.internal_language = this.value.trim();
        saveSettingsDebounced();
    });
    $('#ai_translate_display_mode').on('change', async function () {
        settings.display_mode = this.value;
        saveSettingsDebounced();
        await applyDisplayModeChange();
    });
    $('#ai_translate_show_outgoing').on('input', function () {
        settings.show_outgoing = this.checked;
        saveSettingsDebounced();
        const chat = getContext().chat;
        for (let i = 0; i < chat.length; i++) {
            renderBelowView(i);
        }
    });
    bindRange('#ai_translate_context_messages', '#ai_translate_context_messages_value', (value) => {
        settings.context_messages = value;
        saveSettingsDebounced();
    });
    bindRange('#ai_translate_temperature', '#ai_translate_temperature_value', (value) => {
        settings.temperature = value;
        saveSettingsDebounced();
    });
    $('#ai_translate_max_tokens').on('input', function () {
        settings.max_tokens = Number(this.value) || defaultSettings.max_tokens;
        saveSettingsDebounced();
    });
    $('#ai_translate_reasoning').on('input', function () {
        settings.translate_reasoning = this.checked;
        saveSettingsDebounced();
    });
    $('#ai_translate_prompt').on('input', function () {
        settings.custom_prompt = this.value;
        saveSettingsDebounced();
    });
    $('#ai_translate_prompt_reset').on('click', async function () {
        const confirmed = await callGenericPopup(translate('Reset the system prompt to the default?'), POPUP_TYPE.CONFIRM);
        if (!confirmed) {
            return;
        }
        settings.custom_prompt = '';
        $('#ai_translate_prompt').val('');
        saveSettingsDebounced();
    });
    $('#ai_translate_test_button').on('click', onTestConnection);
    $('#ai_translate_chat').on('click', onTranslateChatClick);
    $('#ai_translate_clear').on('click', onClearClick);
    $('#ai_translate_input_message').on('click', onTranslateInputClick);
    $('#ai_translate_wand_chat').on('click', onTranslateChatClick);
    $('#ai_translate_wand_clear').on('click', onClearClick);

    for (const eventType of [event_types.SECRET_WRITTEN, event_types.SECRET_DELETED, event_types.SECRET_ROTATED]) {
        eventSource.on(eventType, (/** @type {string} */ key) => {
            if (key === SECRET_KEYS.CUSTOM || Object.values(SOURCE_KEYS).includes(key)) {
                updateKeyButton();
            }
        });
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------------------------------------------------

export async function init() {
    settings = getSettings();

    const settingsHtml = await renderExtensionTemplateAsync(EXT_PATH, 'settings');
    const buttonsHtml = await renderExtensionTemplateAsync(EXT_PATH, 'buttons');

    const $translationContainer = $('#translation_container');
    if ($translationContainer.length) {
        $translationContainer.after(settingsHtml);
    } else {
        $('#extensions_settings2').append(settingsHtml);
    }
    $('#translate_wand_container').append(buttonsHtml);

    loadSettingsToUi();
    wireSettingsUi();

    observeChatDom();

    eventSource.on(event_types.CHAT_CHANGED, () => collapsed.clear());
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, onCharacterMessageRendered);
    eventSource.on(event_types.USER_MESSAGE_RENDERED, onUserMessageRendered);
    eventSource.on(event_types.MESSAGE_SWIPED, onMessageSwiped);
    eventSource.on(event_types.MESSAGE_UPDATED, onMessageUpdated);
    eventSource.on(event_types.MESSAGE_REASONING_EDITED, onReasoningEdited);
    eventSource.on(event_types.MESSAGE_REASONING_DELETED, onReasoningDeleted);
    eventSource.on(event_types.IMPERSONATE_READY, onImpersonateReady);

    $(document).on('click', '.mes_ai_translate', onMesButtonClick);
    $(document).on('click', '.ai_translate_header', onBelowHeaderClick);

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'ai-translate',
        alias: ['aitranslate'],
        helpString: 'Translates text with the AI Chat Translation extension. Uses the "My language" setting if no target is given.',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'target',
                description: 'Target language',
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: false,
                acceptsMultiple: false,
            }),
        ],
        unnamedArgumentList: [
            new SlashCommandArgument('The text to translate', ARGUMENT_TYPE.STRING, true, false, ''),
        ],
        callback: async (args, value) => {
            const target = args?.target ? String(args.target) : settings.target_language;
            return await enqueue(() => translateText(String(value), target, {}));
        },
        returns: ARGUMENT_TYPE.STRING,
    }));

    console.debug(LOG_PREFIX, 'initialized');
}
