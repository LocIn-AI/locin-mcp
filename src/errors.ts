import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { LocinApiError, LocinNetworkError } from './client.js';

/** An error the tool raises itself, with a message meant for the model. */
export class ToolInputError extends Error {}

const KEYS_PAGE = 'https://app.locin.dev (Settings > Developer)';

/** Turns any failure into an isError tool result with a message the model can act on. No stack traces. */
export function toToolError(err: unknown): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: describeError(err) }] };
}

export function describeError(err: unknown): string {
  if (err instanceof LocinApiError) return describeApiError(err);
  if (err instanceof LocinNetworkError || err instanceof ToolInputError) return err.message;
  if (err instanceof Error && err.message) return `Unexpected error: ${err.message}`;
  return 'Unexpected error.';
}

function describeApiError(err: LocinApiError): string {
  // Drop the API's trailing period so the sentences below read cleanly.
  const msg = err.serverMessage.replace(/[.\s]+$/, '');
  switch (err.status) {
    case 400:
      return `LocIn rejected the request (400): ${msg}. Fix the arguments and try again.`;
    case 401:
      return (
        'LocIn rejected the API key (401). It may be mistyped, revoked or expired. ' +
        `Check LOCIN_API_KEY, or create a new key at ${KEYS_PAGE}.`
      );
    case 403: {
      const missing = /missing required scopes: (.+)$/i.exec(msg) ?? /endpoint requires: (.+)$/i.exec(msg);
      if (missing) {
        return (
          `The API key does not have the scope this tool needs (${missing[1]}). ` +
          `Create a key that includes it at ${KEYS_PAGE} and update LOCIN_API_KEY. LocIn said: ${msg}`
        );
      }
      if (/not accessible via API key/i.test(msg)) {
        return `This LocIn endpoint only works from the dashboard, not with an API key. LocIn said: ${msg}`;
      }
      return (
        `LocIn refused the request (403): ${msg}. This is usually a plan limit or missing edit access to the project. ` +
        'Do not retry unchanged; tell the user, who can upgrade or buy tokens at https://app.locin.dev.'
      );
    }
    case 404:
      return (
        `Not found (404): ${msg}. The id may be wrong, or the project is not shared with this key's user. ` +
        'Use list_projects (and list_strings) to find valid ids.'
      );
    case 409:
      return `Conflict (409): ${msg}.`;
    case 429: {
      const wait = err.retryAfterSeconds ?? 1;
      return `LocIn rate limit hit (429) even after one retry: ${msg}. Wait ${wait} second(s) before calling again.`;
    }
    case 503:
      return `The LocIn translation model is unavailable right now (503): ${msg}. Tokens for work that did not happen are refunded. Try again later.`;
    default:
      if (err.status >= 500) return `LocIn server error (${err.status}): ${msg}. Try again later.`;
      return `LocIn returned ${err.status}: ${msg}.`;
  }
}
