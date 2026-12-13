import { z } from 'zod';
import type { LocinClient } from '../client.js';
import { language, projectId, readOnly, safe, type ToolContext } from './shared.js';

interface TranslationRow {
  language: string;
  translatedText: string;
  verified?: boolean;
  verificationStatus?: string;
}

interface StringRow {
  id: number;
  key: string;
  sourceText: string | null;
  sourceLanguage?: string;
  fileName?: string | null;
  context?: string | null;
  translations?: TranslationRow[];
}

interface StringsPage {
  data: StringRow[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

/** Drops database bookkeeping and keys translations by language, so the model reads less. */
export function compactString(s: StringRow) {
  const translations: Record<string, { text: string; verified?: boolean; verificationStatus?: string }> = {};
  for (const t of s.translations ?? []) {
    translations[t.language] = {
      text: t.translatedText,
      verified: t.verified,
      verificationStatus: t.verificationStatus,
    };
  }
  return {
    id: s.id,
    key: s.key,
    fileName: s.fileName,
    sourceLanguage: s.sourceLanguage,
    sourceText: s.sourceText,
    context: s.context ?? undefined,
    translations,
  };
}

async function fetchStrings(client: LocinClient, id: number, query: Record<string, string | number | undefined>) {
  return client.get<StringsPage>(`/projects/${id}/strings`, { query });
}

const KEY_NOTE =
  'Keys of strings uploaded as nested JSON are stored per segment, so a nested key like "checkout.cart.title" ' +
  'comes back as "title"; flat keys come back whole.';

export function registerStringTools({ server, client }: ToolContext) {
  server.registerTool(
    'list_strings',
    {
      title: 'List strings',
      description:
        'List source strings of a project with their translations, newest first, one page at a time. ' +
        'Filters: fileName, search (in keys and source text, case-insensitive), keyPrefix, and status ' +
        '("untranslated" = no translation in any language yet, "translated" = at least one). ' +
        'Each translation shows verified and verificationStatus (UNCHECKED, PASSED, FAILED). ' +
        `${KEY_NOTE} Calls GET /projects/:id/strings. Scope: projects:read.`,
      inputSchema: {
        projectId,
        fileName: z.string().optional().describe('Only strings in this file, e.g. "common".'),
        search: z.string().optional().describe('Text to look for in keys and source text.'),
        keyPrefix: z.string().optional().describe('Only keys starting with this.'),
        status: z.enum(['translated', 'untranslated']).optional(),
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(100).default(25).describe('Strings per page, 1 to 100.'),
      },
      annotations: { title: 'List strings', ...readOnly },
    },
    safe(async (args: { projectId: number; fileName?: string; search?: string; keyPrefix?: string; status?: string; page: number; limit: number }) => {
      const { projectId: id, ...query } = args;
      const res = await fetchStrings(client, id, query);
      return { strings: res.data.map(compactString), ...res.meta };
    }),
  );

  server.registerTool(
    'get_string',
    {
      title: 'Get string',
      description:
        'Find a string by its key and return it with all its translations. With historyLanguage, also return ' +
        'the current translation in that language and up to 50 earlier versions. ' +
        'The API has no lookup by key, so this searches with keyPrefix and keeps exact matches; when the same key ' +
        `exists in several files or parents, all matches are returned. ${KEY_NOTE} ` +
        'Calls GET /projects/:id/strings and GET /projects/:id/strings/:stringId/history. Scope: projects:read.',
      inputSchema: {
        projectId,
        key: z.string().min(1).describe('The string key, e.g. "nav.home".'),
        fileName: z.string().optional().describe('Limit the search to one file.'),
        historyLanguage: language.optional().describe('Also fetch the translation history in this language.'),
      },
      annotations: { title: 'Get string', ...readOnly },
    },
    safe(async (args: { projectId: number; key: string; fileName?: string; historyLanguage?: string }) => {
      const { projectId: id, key, fileName } = args;
      const exact = async (k: string) => {
        const res = await fetchStrings(client, id, { keyPrefix: k, fileName, limit: 100 });
        return res.data.filter((s) => s.key === k);
      };
      let matches = await exact(key);
      let matchedOn = key;
      const lastSegment = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : '';
      if (matches.length === 0 && lastSegment) {
        matches = await exact(lastSegment);
        matchedOn = lastSegment;
      }
      if (matches.length === 0) {
        return `No string with key "${key}"${fileName ? ` in file "${fileName}"` : ''}. Use list_strings with search to look around.`;
      }
      const strings = await Promise.all(
        matches.slice(0, 5).map(async (s) => {
          const out: Record<string, unknown> = compactString(s);
          if (args.historyLanguage) {
            out.history = await client.get(`/projects/${id}/strings/${s.id}/history`, {
              query: { language: args.historyLanguage },
            });
          }
          return out;
        }),
      );
      return {
        matchedOn,
        note:
          matchedOn !== key
            ? `No flat key "${key}" exists; these strings have the last segment "${matchedOn}". Check fileName and context to pick the right one.`
            : undefined,
        totalMatches: matches.length,
        strings,
      };
    }),
  );

  server.registerTool(
    'upsert_strings',
    {
      title: 'Create or update source strings',
      description:
        'Create or update up to 1,000 source strings in one call. Strings are matched by key inside their file: ' +
        'new keys are created, existing keys get the new source text (and context, if given). It does not translate; ' +
        'call translate_strings afterwards. fileName defaults to "default". sourceLanguage is required when a file ' +
        'is new and must match the file\'s source language otherwise. Keys are stored flat: do not use this to edit ' +
        'strings of a file that was uploaded as nested JSON (it would add a second, flat copy); re-upload that file ' +
        'with upload_file instead. Rate limit: 3 calls a second, 30 a minute. ' +
        'Calls POST /projects/:id/strings/bulk. Scope: projects:write.',
      inputSchema: {
        projectId,
        sourceLanguage: language.optional().describe('Source language of the strings. Required for a new file.'),
        strings: z
          .array(
            z.object({
              key: z.string().min(1),
              text: z.string().min(1).describe('Source text.'),
              context: z.string().optional().describe('Where the string appears, for translators.'),
              fileName: z.string().optional().describe('File to put the string in, e.g. "common".'),
            }),
          )
          .min(1)
          .max(1000),
      },
      annotations: { title: 'Create or update source strings', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    safe(async (args: { projectId: number; sourceLanguage?: string; strings: unknown[] }) =>
      client.post(`/projects/${args.projectId}/strings/bulk`, {
        body: { sourceLanguage: args.sourceLanguage, strings: args.strings },
      }),
    ),
  );

  server.registerTool(
    'delete_strings',
    {
      title: 'Delete strings',
      description:
        'Permanently delete strings and all their translations, by string id (from list_strings or get_string). ' +
        'Cannot be undone. Rate limit: 3 calls a second, 30 a minute. ' +
        'Calls POST /projects/:id/strings/bulk-delete. Scope: projects:write.',
      inputSchema: {
        projectId,
        stringIds: z.array(z.number().int().positive()).min(1).max(1000),
      },
      annotations: { title: 'Delete strings', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    safe(async (args: { projectId: number; stringIds: number[] }) =>
      client.post(`/projects/${args.projectId}/strings/bulk-delete`, { body: { stringIds: args.stringIds } }),
    ),
  );

  server.registerTool(
    'set_translations',
    {
      title: 'Set translations',
      description:
        'Write translations by hand: create or replace up to 1,000 translations in one language. Use it to fix a ' +
        'translation or to save your own. The replaced text stays in the string history. Does not use the model ' +
        'and is not charged. Rate limit: 3 calls a second, 30 a minute. ' +
        'Calls PUT /projects/:id/translations/bulk. Scope: projects:write.',
      inputSchema: {
        projectId,
        language: language.describe('Target language of every item.'),
        translations: z
          .array(
            z.object({
              stringId: z.number().int().positive(),
              text: z.string().min(1).describe('The translated text.'),
              verified: z.boolean().optional().describe('Mark the translation as reviewed.'),
              verificationStatus: z.enum(['UNCHECKED', 'PASSED', 'FAILED']).optional(),
            }),
          )
          .min(1)
          .max(1000),
      },
      annotations: { title: 'Set translations', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    safe(
      async (args: {
        projectId: number;
        language: string;
        translations: { stringId: number; text: string; verified?: boolean; verificationStatus?: string }[];
      }) =>
        client.put(`/projects/${args.projectId}/translations/bulk`, {
          body: {
            language: args.language,
            translations: args.translations.map(({ text, ...t }) => ({ ...t, translatedText: text })),
          },
        }),
    ),
  );
}
