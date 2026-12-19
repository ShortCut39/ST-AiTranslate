/**
 * SillyTavern server plugin: live model lists for the "AI Chat Translation" extension.
 *
 * Some chat completion sources (Z.AI) expose a provider /models endpoint that needs the API
 * key, but SillyTavern's own /api/backends/chat-completions/status route has no branch for
 * them and the client only ships a static list. This route fetches the live list on the server,
 * where the stored key is available, and returns bare model ids – the key is never exposed.
 *
 * Route:  POST /api/plugins/ai-translate-models/models
 * Body:   { chat_completion_source: "zai", zai_endpoint?: "common"|"coding", reverse_proxy?: string, secret_id?: string }
 * Returns: { data: string[] }  – or { error: string } with a 4xx/5xx status.
 */
import { readSecret, SECRET_KEYS } from '../../src/endpoints/secrets.js';

export const info = {
    id: 'ai-translate-models',
    name: 'AI Translate Model Lists',
    description: 'Live model lists (Z.AI) for the AI Chat Translation extension, using the API keys stored in SillyTavern without exposing them.',
};

const SOURCES = {
    zai: {
        key: SECRET_KEYS.ZAI,
        url: (body) => (body.zai_endpoint === 'coding' ? 'https://api.z.ai/api/coding/paas/v4' : 'https://api.z.ai/api/paas/v4'),
    },
};

function parseModelIds(json) {
    const list = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
    return list
        .map((model) => String(model?.id ?? model?.name ?? ''))
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b));
}

export async function init(router) {
    router.post('/models', async (request, response) => {
        try {
            const body = request.body ?? {};
            const source = String(body.chat_completion_source ?? '');
            const config = SOURCES[source];
            if (!config) {
                return response.status(400).json({ error: `Unsupported chat completion source: ${source}` });
            }

            const apiKey = readSecret(request.user.directories, config.key, body.secret_id);
            if (!apiKey) {
                return response.status(400).json({ error: 'No API key saved in SillyTavern for this source' });
            }

            // Same convention as SillyTavern: an explicit base URL overrides the provider default.
            const baseUrl = String(body.reverse_proxy || config.url(body)).replace(/\/+$/, '');
            const result = await fetch(`${baseUrl}/models`, {
                headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
            });

            const text = await result.text();
            if (!result.ok) {
                return response.status(result.status).json({ error: text.slice(0, 300) || result.statusText });
            }

            let json;
            try {
                json = JSON.parse(text);
            } catch {
                return response.status(502).json({ error: 'Provider returned invalid JSON' });
            }

            return response.json({ data: parseModelIds(json).map((id) => ({ id })) });
        } catch (error) {
            return response.status(500).json({ error: error.message });
        }
    });
}

export function exit() {
    // nothing to clean up
}
