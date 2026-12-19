# AI Chat Translation for SillyTavern

Translates chat messages with a **large language model** instead of a classic machine translator.
Unlike Google/DeepL, the model sees the preceding chat lines, so it gets pronouns, forms of address
(du/Sie), invented names, roleplay formatting and tone right.

## Features

- **Two backends, switchable at any time**
  - *Current SillyTavern API* – uses the model you are already chatting with (zero configuration).
  - *Custom OpenAI-compatible endpoint* – any OpenAI-style API (OpenAI, OpenRouter, Groq, a local
    llama.cpp/LM Studio/Ollama, …) with its own model, e.g. a cheap, fast model just for translating.
    Requests are proxied through the SillyTavern server, so no CORS issues and no key exposure needed.
- **Both directions**
  - Character messages → *My language* (free text, e.g. `German, informal du-form`).
  - Your messages → *Chat language* before they are sent (you keep seeing your original text, the AI
    receives the translation).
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
| Translation backend | Connected ST model or custom OpenAI-compatible endpoint |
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
