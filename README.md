# locin-mcp

An [MCP](https://modelcontextprotocol.io) server for [LocIn](https://locin.dev). It lets an AI agent in Claude Code, Cursor, Windsurf, Claude Desktop or any other MCP client read, add and translate your app's strings through the LocIn API.

Ask your agent things like:

- "Which strings in the storefront project have no translation yet?"
- "Add these new checkout strings to LocIn and translate them into German and Japanese."
- "Export the Spanish and French JSON files into `src/locales`."
- "Use 'Warenkorb' for 'cart' in German from now on."
- "Translate the missing strings into French yourself." (see [Translate with your own model](#translate-with-your-own-model))

## Requirements

- Node.js 20 or later for the local server
- A LocIn API key

## Get an API key

1. Sign in at [app.locin.dev](https://app.locin.dev).
2. Open **Settings > Developer** and create a key.
3. Select the scopes you want the agent to have (see [Tools](#tools)). For full use, select `projects:read`, `projects:write`, `translate`, `jobs:read`, `upload` and `export`. For read-only use, select `projects:read` only.
4. Copy the key. It starts with `lk_` and is shown once.

## Hosted server (Streamable HTTP)

Use `https://mcp.locin.dev/mcp` in a client that supports a custom `Authorization` header.
Set it to `Bearer <your LocIn API key>`. Include `projects:read` for authentication plus
the scopes you need. Keep credentials out of URLs and shared configuration.

For example, with `LOCIN_API_KEY` set in your environment, run:

```sh
codex mcp add locin --url https://mcp.locin.dev/mcp --bearer-token-env-var LOCIN_API_KEY
```

The hosted server verifies the key on every request. It accepts `content` and `format`
for locale uploads, or `contentBase64` and `filename` for documents. Exports and text
downloads return inline. For local file paths, writing to disk or downloading DOCX,
use the local server below. You can also download completed files in the dashboard.

Maintainers: run `npx wrangler deploy --dry-run` to check the Worker bundle,
`npx wrangler deploy` from the LocIn Cloudflare account to deploy, and
`npm run smoke -- --remote` with a read-only key to verify production.

### Cursor team plugin

This repository includes a [Cursor plugin](.cursor-plugin/plugin.json) for the hosted server.
You need [LocIn API access](https://locin.dev/pricing) and a Cursor Teams or Enterprise admin.

**Everyone who installs the plugin from your team marketplace uses the same LocIn key.**
If members need different access, use the [personal Cursor setup](#cursor) below instead.

1. In **Dashboard → Plugins & MCPs**, open a [team marketplace](https://docs.grok.com/build/agents-window/plugins) and choose **Manage marketplace → Add plugins from a repository**.
2. Paste `https://github.com/LocIn-AI/locin-mcp`. Review [mcp.json](mcp.json) and limit access to people who may read every project the key can reach.
3. Open **LocIn AI → Configure variables**. For `LOCIN_API_KEY`, enter a dedicated key with only `projects:read`, without the `Bearer` prefix. Keep it out of chat and Git.
4. Install **LocIn AI** from **Customize** and try this prompt.

> List my LocIn projects and ask me to pick one. Then show up to five keys missing a French translation. Make no changes.

Only add other scopes if every member should have them. Write access can change or delete data and translation jobs can use credits.

## Install locally (stdio)

The server runs with `npx`, so there is nothing to install globally. Replace `lk_...` with your key.

### Claude Code

```sh
claude mcp add locin -e LOCIN_API_KEY=lk_... -- npx -y locin-mcp
```

Add `--scope project` to share the server config with your team through `.mcp.json` (each person then sets their own key).

### Cursor

For your own key, use `~/.cursor/mcp.json`. Keep the key out of shared project files.

```json
{
  "mcpServers": {
    "locin": {
      "command": "npx",
      "args": ["-y", "locin-mcp"],
      "env": { "LOCIN_API_KEY": "lk_..." }
    }
  }
}
```

### Claude Desktop

Open **Settings > Developer > Edit Config** and add the server to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "locin": {
      "command": "npx",
      "args": ["-y", "locin-mcp"],
      "env": { "LOCIN_API_KEY": "lk_..." }
    }
  }
}
```

Restart Claude Desktop afterwards.

### Windsurf

Add the same block to `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "locin": {
      "command": "npx",
      "args": ["-y", "locin-mcp"],
      "env": { "LOCIN_API_KEY": "lk_..." }
    }
  }
}
```

### Other clients

Any MCP client that can start a stdio server works: run `npx -y locin-mcp` with `LOCIN_API_KEY` in its environment.

## Configuration

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `LOCIN_API_KEY` | yes | | Your API key (`lk_...`). The server stops with an error if it is missing. |
| `LOCIN_API_BASE_URL` | no | `https://api.locin.dev` | API origin. `/api/v1` is added for you. |
| `LOCIN_HTTP_TIMEOUT_MS` | no | `30000` | Timeout for one API request. Translation and export calls allow longer. |

These are the same variables the LocIn CLI uses.

## Tools

| Tool | What it does | API call | Scope |
| --- | --- | --- | --- |
| `list_projects` | Projects you can open, with files and string counts | `GET /projects` | `projects:read` |
| `get_project` | One project, per-file counts, jobs of the last 24 hours | `GET /projects/:id`, `GET /projects/:id/progress` | `projects:read` |
| `create_project` | Create a project | `POST /projects` | `projects:write` |
| `list_strings` | Strings with translations and full dotted keys; search, file, key prefix, translated/untranslated, missing in one language, QA state; paged | `GET /projects/:id/strings` | `projects:read` |
| `get_string` | One string by its full key (flat or nested), with translations and optional history | `GET /projects/:id/strings?key=`, `GET .../strings/:stringId/history` | `projects:read` |
| `upsert_strings` | Create or update up to 1,000 source strings | `POST /projects/:id/strings/bulk` | `projects:write` |
| `delete_strings` | Delete strings and their translations | `POST /projects/:id/strings/bulk-delete` | `projects:write` |
| `set_translations` | Write up to 1,000 translations by hand, no model, no charge | `PUT /projects/:id/translations/bulk` | `projects:write` |
| `translate_strings` | Machine-translate strings or files as a job, and wait for it | `POST /projects/:id/translate/batch`, `GET /jobs/:jobId` | `translate`, `jobs:read` to wait |
| `translate_one_string` | Translate one string now and get the result back | `POST /translate` | `translate` |
| `improve_translations` | Rewrite existing translations so they read better, with an optional instruction | `POST /translate/improve`, `POST /translate/improve/batch`, `GET /jobs/:jobId` | `translate`, `jobs:read` to wait |
| `get_job` | State of a translation job | `GET /jobs/:jobId` | `jobs:read` |
| `list_jobs` | Active and recent jobs | `GET /jobs` | `jobs:read` |
| `retry_job` | Retry a failed job; only missing translations are redone | `POST /translate/jobs/:jobId/retry` | `translate`, `jobs:read` to wait |
| `export_project` | Export locale files inline or into a folder | `POST /projects/:id/export` | `export` |
| `upload_file` | Upload a locale file from a path or from content | `POST /projects/:id/strings/upload` | `upload` |
| `get_tone_profile` | The project's voice, glossary and do-not-translate terms | `GET /tone-profile/:projectId` | `projects:read` |
| `update_tone_profile` | Change part of the tone profile | `PATCH /tone-profile/:projectId` | `projects:write` |
| `learn_writing_style` | Learn the user's writing style from their own text; returns a tone-profile patch, saves it with `apply` | `POST /tone-profile/:projectId/learn-from-writing`, `PATCH /tone-profile/:projectId` | `projects:write` |
| `prepare_translation` | Strings for your agent to translate, with tone, glossary and masked placeholders | `POST /projects/:id/agent/prepare` | `projects:read` |
| `submit_translations` | Send your agent's translations; LocIn checks them and stores what passes | `POST /projects/:id/agent/submit` | `translate` |
| `translate_document` | Queue a DOCX, Markdown, TXT, TeX or text PDF (path or base64, up to 5 MB) for translation; returns the document id | `POST /projects/:id/documents` | `upload`, `translate` |
| `document_status` | Per-language progress of a document, or the 50 latest documents | `GET /projects/:id/documents/:documentId`, `GET /projects/:id/documents` | `jobs:read` |
| `download_document` | One finished document translation, inline (text) or into a folder | `GET /projects/:id/documents/:documentId/download/:language` | `export` |

The server also offers the resource `locin://projects`, the same list as `list_projects`, and the prompt `translate-with-my-agent`.

Read-only tools are marked `readOnlyHint`. `delete_strings` and `update_tone_profile` (arrays such as the glossary are replaced whole) are marked `destructiveHint`.

### Translate with your own model

Your agent can do the translation itself, with the model you already use in Claude Code or Cursor. This costs no LocIn tokens or translations.

1. `prepare_translation` gives the agent the strings to translate, the project's tone and glossary, and each string with its placeholders masked as `⟦0⟧`, `⟦1⟧`...
2. The agent translates them and sends them back with `submit_translations`, at most 200 per call.
3. LocIn checks every text: placeholders, ICU plurals, untranslated text, length and glossary. It stores what passes and returns the rest with the reason, and the agent fixes and resubmits those.
4. The agent repeats this until nothing is left.

In clients that show MCP prompts, run `translate-with-my-agent` (for example `/mcp__locin__translate-with-my-agent` in Claude Code) with the target languages. Or just ask: "Translate the missing strings into German and French yourself with LocIn."

### Improve, writing style and documents

- `improve_translations` rewrites translations that already exist. One string in one language comes back at once with the text before and after; anything more runs as a job. The replaced text stays in the string history. Free accounts get 20 improvements a day; prepaid credits pay one credit per translation that changed.
- `learn_writing_style` takes text the user wrote and returns a tone-profile patch. Nothing is saved unless `apply` is true, so the agent can show the patch first. The text is analyzed (the first 40,000 characters) and not stored.
- `translate_document` uploads a whole document and returns its id. The agent polls `document_status` and fetches each language with `download_document`. A PDF comes back as Markdown; a DOCX can only be written to a folder (`outputDir`), not returned inline. Documents cost credits by word count per language.

### Plan limits

Machine translation (`translate_strings`, `translate_one_string`, `retry_job`) counts against your plan: each string in each language is one translation. Free accounts have 200 translations and 200 strings in total and 3 projects. Prepaid credits charge one credit per translation and allow 10 target languages. When a request goes over a limit, LocIn refuses it with 403 before any work starts, and the tool says so. `set_translations` and `submit_translations` never use LocIn's model and are not charged.

### Long jobs

`translate_strings` and `retry_job` wait for the job by default, up to `timeoutSeconds` (120). If the job is still running, they return the `jobId` and the agent can call `get_job` later. The server sends MCP progress notifications while it waits, if the client asks for them.

### Rate limits

LocIn allows 5 requests a second and 100 a minute per endpoint, and less on the bulk routes. On a 429 the server waits for the time in the `Retry-After` header once and tries again; if that fails too, the tool returns an error that says how long to wait.

## Security

- Your API key stays on your machine. The server reads it from its environment and sends it only to the LocIn API (`LOCIN_API_BASE_URL`), in the `X-API-Key` header.
- The server talks to no other service. It has no telemetry.
- `upload_file` reads the local file you name and sends its content to LocIn. `export_project` writes files only when you pass `outputDir`, and does not replace existing files unless `overwrite` is true.
- Give the key only the scopes you need. A key with `projects:read` alone cannot change anything.
- Revoke a key in **Settings > Developer** if it leaks.

## Development

```sh
npm install
npm run build      # dist/index.js
npm test           # vitest, no network
npm run typecheck
```

### Smoke test

`scripts/smoke.mjs` starts the built server over stdio, lists the tools and calls `list_projects`. It makes read-only calls only.

```sh
npm run build
LOCIN_API_KEY=lk_... npm run smoke
# against a local backend:
LOCIN_API_KEY=lk_... LOCIN_API_BASE_URL=http://localhost:5050 npm run smoke
```

You can also inspect the server with the MCP Inspector:

```sh
npx @modelcontextprotocol/inspector -e LOCIN_API_KEY=lk_... node dist/index.js
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
