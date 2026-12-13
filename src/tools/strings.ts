import { z } from 'zod';
import { LocinApiError, type LocinClient } from '../client.js';
import { language, projectId, readOnly, safe, type ToolContext } from './shared.js';

interface TranslationRow {
  language: string;
  translatedText: string;
  verified?: boolean;
  verificationStatus?: string;
}

interface StringRow {
  id: number;
  /** For nested JSON only the last segment ("title"); flat keys are whole. */
  key: string;
  /** The whole dotted key ("checkout.cart.title"). Missing on LocIn APIs older than December 2026. */
  fullKey?: string;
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

type Query = Record<string, string | number | undefined>;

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
    key: s.fullKey ?? s.key,
    fileName: s.fileName,
    sourceLanguage: s.sourceLanguage,
    sourceText: s.sourceText,
    context: s.context ?? undefined,
    translations,
  };
}

async function fetchStrings(client: LocinClient, id: number, query: Query) {
  return client.get<StringsPage>(`/projects/${id}/strings`, { query });
}

/** True when an older LocIn API rejects a query parameter it does not know yet. */
export function isUnsupportedParam(err: unknown): boolean {
  return (
    err instanceof LocinApiError &&
    err.status === 400 &&
    /property (key|missingLanguage|verificationStatus|verificationLanguage) should not exist/.test(err.serverMessage)
  );
}

/** No translation, or an empty one, in `lang`; strings written in `lang` need none. */
export function lacksTranslation(s: StringRow, lang: string): boolean {
  if (s.sourceLanguage === lang) return false;
  const t = s.translations?.find((x) => x.language === lang);
  return !t || t.translatedText.trim() === '';
}

function hasVerificationStatus(s: StringRow, status: string, lang?: string): boolean {
  return (s.translations ?? []).some((t) => t.verificationStatus === status && (!lang || t.language === lang));
}

const LEGACY_KEY_NOTE =
  'This LocIn API returns only the last segment of nested JSON keys (e.g. "title" for "checkout.cart.title"); ' +
  'flat keys are whole.';

/** Pages scanned when an older API cannot filter by language itself: 10 x 100 newest strings. */
const SCAN_PAGES = 10;
const SCAN_LIMIT = 100;

export function registerStringTools({ server, client }: ToolContext) {
  /** Set once the API turns out to predate key / missingLanguage, so later calls skip the failing request. */
  let legacyApi = false;

  const pageResult = (res: StringsPage) => ({
    strings: res.data.map(compactString),
    ...res.meta,
    keyNote: res.data.some((s) => s.fullKey === undefined) ? LEGACY_KEY_NOTE : undefined,
  });

  /** Filters the newest strings locally, for APIs without missingLanguage / verificationStatus. */
  const scanAndFilter = async (
    id: number,
    query: Query,
    keep: (s: StringRow) => boolean,
    page: number,
    limit: number,
  ) => {
    const matches: StringRow[] = [];
    let scanned = 0;
    let total = 0;
    let complete = false;
    for (let p = 1; p <= SCAN_PAGES; p++) {
      const res = await fetchStrings(client, id, { ...query, page: p, limit: SCAN_LIMIT });
      total = res.meta.total;
      scanned += res.data.length;
      matches.push(...res.data.filter(keep));
      if (p >= res.meta.totalPages || res.data.length < SCAN_LIMIT) {
        complete = true;
        break;
      }
    }
    const start = (page - 1) * limit;
    return {
      strings: matches.slice(start, start + limit).map(compactString),
      total: matches.length,
      page,
      limit,
      totalPages: Math.ceil(matches.length / limit),
      note: complete
        ? 'This LocIn API cannot filter by language itself, so the strings were filtered here.'
        : `This LocIn API cannot filter by language itself, so only the newest ${scanned} of ${total} strings were ` +
          'checked here; there may be more matches. Narrow with fileName or keyPrefix.',
      keyNote: LEGACY_KEY_NOTE,
    };
  };

  server.registerTool(
    'list_strings',
    {
      title: 'List strings',
      description:
        'List source strings of a project with their translations, newest first, one page at a time. ' +
        'Each string has its full dotted key, also for files uploaded as nested JSON (e.g. "checkout.cart.title"). ' +
        'Filters: fileName, search (in keys and source text, case-insensitive), keyPrefix (start of the full key), ' +
        'status ("untranslated" = no translation in any language yet, "translated" = at least one), ' +
        'missingLanguage (no translation, or an empty one, in that language; strings written in that language are ' +
        'left out), and verificationStatus with an optional verificationLanguage (e.g. FAILED = needs review). ' +
        'Each translation shows verified and verificationStatus (UNCHECKED, PASSED, FAILED). ' +
        'Calls GET /projects/:id/strings. Scope: projects:read.',
      inputSchema: {
        projectId,
        fileName: z.string().optional().describe('Only strings in this file, e.g. "common".'),
        search: z.string().optional().describe('Text to look for in keys and source text.'),
        keyPrefix: z.string().optional().describe('Only full keys starting with this, e.g. "checkout.".'),
        status: z.enum(['translated', 'untranslated']).optional(),
        missingLanguage: language.optional().describe('Only strings with no translation, or an empty one, in this language.'),
        verificationStatus: z
          .enum(['UNCHECKED', 'PASSED', 'FAILED'])
          .optional()
          .describe('Only strings with a translation in this QA state. FAILED means it needs review.'),
        verificationLanguage: language.optional().describe('Limit verificationStatus to this language.'),
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(100).default(25).describe('Strings per page, 1 to 100.'),
      },
      annotations: { title: 'List strings', ...readOnly },
    },
    safe(
      async (args: {
        projectId: number;
        fileName?: string;
        search?: string;
        keyPrefix?: string;
        status?: string;
        missingLanguage?: string;
        verificationStatus?: string;
        verificationLanguage?: string;
        page: number;
        limit: number;
      }) => {
        const { projectId: id, missingLanguage, verificationStatus, verificationLanguage, page, limit, ...base } = args;
        const filtered = Boolean(missingLanguage || verificationStatus);
        if (filtered && !legacyApi) {
          try {
            return pageResult(
              await fetchStrings(client, id, { ...base, missingLanguage, verificationStatus, verificationLanguage, page, limit }),
            );
          } catch (err) {
            if (!isUnsupportedParam(err)) throw err;
            legacyApi = true;
          }
        }
        if (filtered) {
          const keep = (s: StringRow) =>
            (!missingLanguage || lacksTranslation(s, missingLanguage)) &&
            (!verificationStatus || hasVerificationStatus(s, verificationStatus, verificationLanguage));
          return scanAndFilter(id, base, keep, page, limit);
        }
        return pageResult(await fetchStrings(client, id, { ...base, page, limit }));
      },
    ),
  );

  server.registerTool(
    'get_string',
    {
      title: 'Get string',
      description:
        'Find a string by its full key (e.g. "nav.home" or "checkout.cart.title", flat or nested) and return it ' +
        'with all its translations. With historyLanguage, also return the current translation in that language and ' +
        'up to 50 earlier versions. When the same key exists in several files, all matches are returned; pass ' +
        'fileName to pick one. Calls GET /projects/:id/strings?key=... and ' +
        'GET /projects/:id/strings/:stringId/history. Scope: projects:read.',
      inputSchema: {
        projectId,
        key: z.string().min(1).describe('The full string key, e.g. "checkout.cart.title".'),
        fileName: z.string().optional().describe('Limit the search to one file.'),
        historyLanguage: language.optional().describe('Also fetch the translation history in this language.'),
      },
      annotations: { title: 'Get string', ...readOnly },
    },
    safe(async (args: { projectId: number; key: string; fileName?: string; historyLanguage?: string }) => {
      const { projectId: id, key, fileName } = args;

      const respond = async (matches: StringRow[], matchedOn: string, note?: string) => {
        if (matches.length === 0) {
          return `No string with key "${key}"${fileName ? ` in file "${fileName}"` : ''}. Use list_strings with search or keyPrefix to look around.`;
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
        return { matchedOn, note, totalMatches: matches.length, strings };
      };

      if (!legacyApi) {
        try {
          const res = await fetchStrings(client, id, { key, fileName, limit: 100 });
          return respond(res.data.filter((s) => (s.fullKey ?? s.key) === key), key);
        } catch (err) {
          if (!isUnsupportedParam(err)) throw err;
          legacyApi = true;
        }
      }

      // Older APIs: no lookup by key, and nested keys only carry their last segment.
      const exact = async (k: string) => {
        const res = await fetchStrings(client, id, { keyPrefix: k, fileName, limit: 100 });
        return res.data.filter((s) => s.key === k);
      };
      const matches = await exact(key);
      const lastSegment = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : '';
      if (matches.length > 0 || !lastSegment) return respond(matches, key);
      return respond(
        await exact(lastSegment),
        lastSegment,
        `${LEGACY_KEY_NOTE} No flat key "${key}" exists; these strings have the last segment "${lastSegment}". ` +
          'Check fileName and context to pick the right one.',
      );
    }),
  );

  server.registerTool(
    'upsert_strings',
    {
      title: 'Create or update source strings',
      description:
        'Create or update up to 1,000 source strings in one call. Strings are matched by full key inside their file: ' +
        'new keys are created, existing keys get the new source text (and context, if given). In a file uploaded as ' +
        'nested JSON, a dotted key such as "checkout.cart.title" updates the nested string, and new dotted keys are ' +
        'added inside the same nested structure; a key that names a group of keys (e.g. "checkout.cart") is rejected. ' +
        'It does not translate; call translate_strings afterwards. fileName defaults to "default". sourceLanguage is ' +
        'required when a file is new and must match the file\'s source language otherwise. ' +
        'Rate limit: 3 calls a second, 30 a minute. ' +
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
