# Contributing

Thanks for helping. Issues and pull requests are welcome at https://github.com/LocIn-AI/locin-mcp.

## Setup

```sh
npm install
npm run typecheck
npm test
npm run build
```

Node.js 20 or later. Tests use a mocked `fetch` and need no network or API key.

## Layout

- `src/config.ts` reads the environment variables.
- `src/client.ts` is the HTTP client for the LocIn API (auth header, 429 retry, errors).
- `src/errors.ts` turns errors into tool results the model can act on.
- `src/tools/` holds the tools, grouped by area.
- `scripts/smoke.mjs` is the end-to-end check against a real API (see the README).

## Rules for tools

- Only call API routes that accept an API key (routes with `@RequiredScopes` in the LocIn backend). Do not guess routes or fields; check them against the [API reference](https://locin.dev/developers/api).
- Each tool description says what it does, the route it calls, the scope it needs, and any plan limit.
- Mark read-only tools with `readOnlyHint: true` and tools that delete or replace data with `destructiveHint: true`.
- Return compact JSON. Drop fields the model does not need.
- Errors go through `toToolError`. Never return stack traces.
- Add a test for each new tool: at least a success case and an error case.

## Pull requests

Keep them small and focused, with a short description of what changed and why. Run `npm run typecheck && npm test` before you push.
