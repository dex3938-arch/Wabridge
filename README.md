# WaBridge

A self-hosted, multi-workspace WhatsApp platform: a shared team inbox, contacts CRM, safe campaigns, keyword automations, a multi-provider AI assistant (**Google Gemini**, **Groq**, and **Anthropic Claude**), a REST API, and a **Super admin portal** to manage all workspaces and monitor usage.

WhatsApp numbers connect via QR code using the built-in **Baileys** engine by default (no Docker required), or an external WhatsApp engine (`ENGINE_URL`). The official Meta Cloud API is also supported as an optional channel.

---

## Key Features

- **Super Admin Portal (`/platform`)**: View every workspace/business using WaBridge, team sizes, linked numbers, chats, messages today/week, pending AI drafts, running campaigns, and audit logs. Approve/suspend signups, create workspaces, reassign numbers, and open workspaces in read-only mode.
- **Multi-Workspace Isolation**: Separate SQLite database per workspace (`data/workspaces/ws-*.sqlite`), scoped media folders, and owner-controlled chat sharing for team members.
- **Multi-Provider AI Automation**:
  - **Google Gemini** (`gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-3.6-flash`, `gemini-3.5-flash-lite`, `gemini-4-neon`)
  - **Groq** (`llama-3.3-70b-versatile`, `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `llama-3.1-8b-instant`)
  - **Anthropic Claude** (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`)
  - Automatic lead extraction, confidence-based auto-reply vs draft approval queue, and ✨ AI composer draft inside Inbox.
- **Inbox & Controls**: Real-time SSE updates, per-chat bot pause/handoff, Opt-out (`STOP`) safety checks across all channels, internal notes, message deletion, chat history clear, and conversation deletion.

---

## Quick Start

```bash
npm install
npm run build
npm start
```

Open `http://localhost:8080/signup` (marketing site at `http://localhost:8080/`).

### Environment Variables

See [`.env.example`](.env.example) for all options:
- `SUPER_ADMIN_EMAIL` / `SUPER_ADMIN_PASSWORD` / `SUPER_ADMIN_NAME`: Platform owner credentials.
- `WABRIDGE_SECRET`: Cookie signing secret (auto-generated if omitted).
- `GEMINI_API_KEY` / `GROQ_API_KEY` / `ANTHROPIC_API_KEY`: Optional server-wide key for the primary workspace (each workspace can also configure its own AI key in **Automations & AI**).
- `ENGINE_URL` / `ENGINE_API_KEY`: Optional external engine. Leave unset to use the built-in Baileys engine.

---

## Tests

```bash
npm test                 # Unit tests (consent keywords, AI parsing, provider detection)
npm run test:features    # End-to-end multi-workspace, Super Admin, & AI workflow tests
npm run check            # Smoke test
```
