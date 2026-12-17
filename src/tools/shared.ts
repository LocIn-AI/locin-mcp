import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { LocinClient } from '../client.js';
import { toToolError } from '../errors.js';

export type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export interface ToolContext {
  server: McpServer;
  client: LocinClient;
  localFiles: boolean;
  /** Injected so tests can skip real waiting while polling jobs. */
  sleep: (ms: number) => Promise<void>;
}

/** The 30 languages the LocIn API accepts (SUPPORTED_LANGUAGE_CODES in the backend). */
export const LANGUAGES = [
  'en', 'tr', 'es', 'fr', 'de', 'it', 'pt', 'ja', 'ko', 'zh',
  'zh-Hant', 'ar', 'ru', 'nl', 'pl', 'sv', 'da', 'nb', 'fi', 'cs',
  'uk', 'el', 'ro', 'hu', 'he', 'hi', 'id', 'th', 'vi', 'ms',
] as const;
export const language = z.enum(LANGUAGES);

export const projectId = z.number().int().positive().describe('Project ID, from list_projects.');
export const jobId = z.guid().describe('Job ID (UUID) returned by translate_strings or retry_job.');

// Hosted tools reject filesystem arguments rather than silently ignoring the caller's destination.
export const localOutput = {
  outputDir: z.string().optional().describe('Absolute directory to write the files into.'),
  overwrite: z.boolean().default(false).describe('Replace files that already exist in outputDir.'),
};

/** Runs a tool body and converts the value or the error into a CallToolResult. */
export function safe<A>(fn: (args: A, extra: Extra) => Promise<unknown>) {
  return async (args: A, extra: Extra): Promise<CallToolResult> => {
    try {
      return ok(await fn(args, extra));
    } catch (err) {
      return toToolError(err);
    }
  };
}

export function ok(value: unknown): CallToolResult {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text', text }] };
}

export const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
