# AI Chat Translation for SillyTavern

Translates chat messages with a **large language model** instead of a classic machine translator.
Unlike Google/DeepL, the model sees the preceding chat lines, so it gets pronouns, forms of address
(du/Sie), invented names, roleplay formatting and tone right.

## Features

- **Three backends, switchable at any time**
  - *Current SillyTavern API* – uses the model you are already chatting with (zero configuration).
  - *Configured SillyTavern endpoint* – any **other** chat completion source you have set up in SillyTavern
    (OpenAI, Claude, OpenRouter, NanoGPT, DeepSeek, a local `custom` endpoint, …), independent of the one used
    for the roleplay. Pick a **connection profile** (from the Connection Manager) to fill source, model and URL,
    or choose the source manually and load its model list. Requests go through the SillyTavern server, which
    attaches the API key stored for that source – no key exposure, no CORS, the active connection stays untouched.
  - *Custom OpenAI-compatible endpoint* – URL + model with the "Custom (OpenAI-compatible)" key
    (OpenAI, OpenRouter, Groq, a local llama.cpp/LM Studio/Ollama, …), also proxied through the SillyTavern server.
- **Both directions**
  - Character messages → *My language* (free text, e.g. `German, informal du-form`).
  - Your messages → *Chat language* before they are sent (the AI receives the translation; you keep seeing
    your original text, optionally with the sent translation shown below it – "AI → English").
- **Auto-mode** (none / responses / inputs / both) plus a per-message button (🤖) for manual
  translate ↔ remove. **Shift+click** forces a re-translation.
- **Display modes** for character messages: *below the original* (collapsible, default) or
  *replace original* (SillyTavern's native `display_text`).
- **Context window**: the last N chat lines are sent along for accuracy (default 4, 0 = off).
- **Reasoning / thoughts** can be translated as well.
- **Caching**: translations are stored inside the chat (`message.extra.ai_translate`) together with a
  hash of the source text – nothing is translated twice, and edits/swipes are detected automatically.
- *Translate whole chat* and *Clear translations* bulk actions, a *Translate input* button in the magic-wand
  menu, a connection test, an editable system prompt, and the `/ai-translate` slash command.
- English and German UI.

## Installation

**From GitHub** (the repository is private – use a GitHub account with access):

```bash
cd SillyTavern/public/scripts/extensions/third-party
git clone https://github.com/ShortCut39/ST-AiTranslate.git ai-translate
```

Or in SillyTavern: *Extensions* panel → `Install extension` → paste
`https://github.com/ShortCut39/ST-AiTranslate.git` (for a private repo embed a token:
`https://<token>@github.com/ShortCut39/ST-AiTranslate.git`).

**Manual:** copy this folder into SillyTavern's extension directory:

```text
SillyTavern/public/scripts/extensions/third-party/ai-translate/
├── manifest.json
├── index.js
├── style.css
├── settings.html
├── buttons.html
├── clearConfirm.html
└── i18n/de-de.json
```

(or install it as a per-user extension under `data/<user-handle>/extensions/`), then reload SillyTavern.

Requires SillyTavern ≥ 1.13.

## Configuration (Extensions panel → AI Chat Translation)

| Setting | Meaning |
|---|---|
| Translation backend | Connected ST model, a configured SillyTavern endpoint (source/profile) or a custom OpenAI-compatible endpoint |
| Connection profile / Chat Completion source / Model | Only for the configured-endpoint backend. A selected connection profile (Connection Manager, chat-completion profiles only) determines source, model and URL; otherwise pick a source – the model defaults to what SillyTavern has saved for it – and pick a model (static lists like Z.AI/DeepSeek/xAI appear automatically, dynamic ones are fetched via the ⟳ button or automatically when a key is saved). Source-specific SillyTavern settings (`zai_endpoint`, `siliconflow_endpoint`, `workers_ai_account_id`, custom headers, reasoning) are passed through. The key button opens SillyTavern's key manager for the selected source. Text-completion profiles (KoboldCpp, Ollama, Horde …), named reverse proxies and Vertex AI are not supported. |
| Endpoint URL / Model name / API Key | Only for the custom backend. The key button opens SillyTavern's key manager for **Custom (OpenAI-compatible)** – the same key slot used by ST's "Custom" chat completion source. |
| Auto-mode | Which messages are translated automatically as they arrive |
| My language | Target language for character messages (free text, style hints allowed) |
| Chat language | Target language for your own messages before sending |
| Show translation of character messages | Below the original / Replace original |
| Context messages | Number of previous chat lines sent along (0 = off) |
| Temperature | Custom backend only; the connected ST backend uses its own sampler settings |
| Max response tokens | Response length limit for the translation request |
| System prompt | Empty = built-in prompt. Placeholders: `{{lang}}`, `{{speaker}}`, plus SillyTavern macros like `{{user}}` / `{{char}}` |

## Notes

- Translating costs tokens on the chosen backend – one request per (new or changed) message.
- Don't run the built-in *Chat Translation* extension in auto-mode at the same time; both would fight over
  `display_text` when "Replace original" is used.
- The per-message translation is cached per message, not per swipe; swiping re-translates automatically
  in auto-mode (or clears the stale translation).
- Text-completion backends (KoboldAI & co.) receive the request in your current instruct format; chat
  completion backends receive it as a system + user message.

### Live model lists (optional server plugin)

SillyTavern only ships a **static** model list for some sources (Z.AI, DeepSeek, xAI, …) and its server has no
`/status` route for them, so a UI extension cannot fetch their live model list – the API key is (by design) not
readable in the browser. The optional server plugin closes this gap:

```text
SillyTavern/plugins/ai-translate-models/   ← copy the folder server-plugin/ai-translate-models from this repo
```

then set `enableServerPlugins: true` in `config.yaml` and restart SillyTavern. The plugin adds
`POST /api/plugins/ai-translate-models/models`, which fetches `…/models` on the server with the key stored for
the source (Z.AI, common or coding endpoint) and returns bare model ids – nothing is exposed. With the plugin
active, the model field of the configured-endpoint backend is filled **live from Z.AI** automatically (and the ⟳
button reports "live from provider"); without it you get SillyTavern's static list plus the hint to install the
plugin, and you can always type any model id manually. Server plugins run code on the server – enable them only
for plugins you trust.
