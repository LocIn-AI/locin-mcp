import { z } from 'zod';
import type { LocinClient } from '../client.js';
import { language, projectId, safe, type ToolContext } from './shared.js';

export interface Issue {
  code: string;
  severity: 'error' | 'warning';
  message: string;
}

export interface PrepareItem {
  stringId: number;
  key: string;
  sourceText: string;
  maskedText: string;
  placeholders: string[];
  maxLength: number | null;
  context: string | null;
  languages: string[];
}

export interface PrepareResponse {
  sessionId: string;
  sourceLanguage: string;
  tone: { summary: string; rules: string[] };
  glossary: { term: string; doNotTranslate: boolean; translations: Record<string, string> }[];
  instructions: string;
  items: PrepareItem[];
  remaining: number;
}

export interface SubmitResponse {
  jobId: string;
  accepted: { stringId: number; language: string; warnings: Issue[] }[];
  rejected: { stringId: number; language: string; issues: Issue[] }[];
  summary: { accepted: number; rejected: number; warnings: number };
}

/** The most translations one submit call accepts. The tools teach 200 per call to keep calls small. */
export const SUBMIT_MAX = 500;
export const SUBMIT_CHUNK = 200;

/** LocIn returns bodies as they are; this also accepts a `{ data: ... }` envelope in case one is added. */
export function unwrap<T>(body: unknown, field: string): T {
  if (body && typeof body === 'object' && !(field in body) && 'data' in body) {
    return (body as { data: T }).data;
  }
  return body as T;
}

export const LOOP = [
  '1. Call prepare_translation with the target languages. It returns instructions, the tone, the glossary and up to 100 items.',
  '2. Translate each item\'s maskedText into each of the item\'s languages yourself. Keep every ⟦n⟧ token exactly once ' +
    '(do not translate, renumber or drop them). Keep ICU plural/select structure and argument names, translate only the ' +
    'text inside the branches, and add the plural categories the target language needs (e.g. one/few/many/other for ru). ' +
    'Follow the tone rules and the glossary (doNotTranslate terms stay as they are), and stay within maxLength.',
  '3. Call submit_translations with {stringId, language, text} for each result, at most 200 per call, with the sessionId, ' +
    'your own model id as model and your client name as agent.',
  '4. For each rejected item, fix the text using the issue messages and submit it again.',
  '5. While prepare_translation reports remaining > 0, call it again and repeat.',
].join('\n');

const NO_COST =
  'This uses your own model, so LocIn charges no translation credits. LocIn checks every submitted text ' +
  '(placeholders, ICU plurals, untranslated text, length, glossary) and stores only what passes.';

export async function prepare(
  client: LocinClient,
  id: number,
  body: { languages: string[]; fileNames?: string[]; stringIds?: number[]; onlyMissing?: boolean; limit?: number },
) {
  return unwrap<PrepareResponse>(await client.post(`/projects/${id}/agent/prepare`, { body }), 'sessionId');
}

/** A compact text form of the prepare result: shared context once, then one JSON line per item. */
export function formatPrepare(res: PrepareResponse): string {
  const items = res.items ?? [];
  const head = `sessionId: ${res.sessionId}\nsourceLanguage: ${res.sourceLanguage}\nitems: ${items.length}\nremaining after these: ${res.remaining}`;
  if (items.length === 0) {
    return `${head}\n\nNothing to translate: no string is missing a translation in the requested languages.`;
  }
  const lines = [head, '', `Instructions:\n${res.instructions}`];
  if (res.tone && (res.tone.summary || res.tone.rules?.length)) {
    lines.push('', `Tone: ${res.tone.summary ?? ''}`.trimEnd(), ...(res.tone.rules ?? []).map((r) => `- ${r}`));
  }
  if (res.glossary?.length) {
    lines.push('', 'Glossary:');
    for (const g of res.glossary) {
      const t = Object.entries(g.translations ?? {}).map(([lang, text]) => `${lang}: ${text}`).join(', ');
      lines.push(`- ${g.term}${g.doNotTranslate ? ' (do not translate)' : ''}${t ? ` -> ${t}` : ''}`);
    }
  }
  lines.push('', 'Items (one per line; ⟦n⟧ stands for placeholders[n]):');
  for (const it of items) {
    const row: Record<string, unknown> = { stringId: it.stringId, key: it.key, maskedText: it.maskedText };
    if (it.placeholders?.length) row.placeholders = it.placeholders;
    if (it.maxLength != null) row.maxLength = it.maxLength;
    if (it.context) row.context = it.context;
    row.languages = it.languages;
    lines.push(JSON.stringify(row));
  }
  lines.push(
    '',
    `Next: translate every item into each of its languages, then call submit_translations with sessionId "${res.sessionId}" (at most 200 translations per call).` +
      (res.remaining > 0 ? ` After that, call prepare_translation again: ${res.remaining} more are waiting.` : ''),
  );
  return lines.join('\n');
}

/** Summary, rejected items with their issues and the warnings. Accepted items are not echoed. */
export function formatSubmit(res: SubmitResponse): string {
  const s = res.summary ?? { accepted: res.accepted?.length ?? 0, rejected: res.rejected?.length ?? 0, warnings: 0 };
  const lines = [`Stored ${s.accepted} translation(s), rejected ${s.rejected}, ${s.warnings} warning(s). Job ${res.jobId}.`];
  const issueText = (i: Issue) => `${i.severity === 'warning' ? 'warning ' : ''}${i.code}: ${i.message}`;
  if (res.rejected?.length) {
    lines.push('', 'Rejected (not stored). Fix these and submit them again:');
    for (const r of res.rejected) lines.push(`- string ${r.stringId} [${r.language}]: ${r.issues.map(issueText).join('; ')}`);
  }
  const warned = (res.accepted ?? []).filter((a) => a.warnings?.length);
  if (warned.length) {
    lines.push('', 'Stored with warnings (check them):');
    for (const a of warned) lines.push(`- string ${a.stringId} [${a.language}]: ${a.warnings.map((w) => `${w.code}: ${w.message}`).join('; ')}`);
  }
  lines.push(
    '',
    res.rejected?.length
      ? 'Next: resubmit the fixed rejected items, then call prepare_translation again if it reported remaining > 0.'
      : 'Next: call prepare_translation again if it reported remaining > 0; otherwise you are done.',
  );
  return lines.join('\n');
}

export function registerAgentTools({ server, client }: ToolContext) {
  server.registerTool(
    'prepare_translation',
    {
      title: 'Prepare strings for you to translate',
      description:
        'Translate with your own model instead of LocIn\'s. Returns strings to translate with the project\'s tone, ' +
        'glossary and instructions; each item\'s maskedText has its placeholders replaced by ⟦0⟧, ⟦1⟧... ' +
        `${NO_COST}\nThe loop:\n${LOOP}\n` +
        'By default only strings missing a translation in a language are returned. ' +
        'Calls POST /projects/:id/agent/prepare. Scope: projects:read.',
      inputSchema: {
        projectId,
        languages: z.array(language).min(1).describe('Target languages.'),
        fileNames: z.array(z.string().min(1)).min(1).optional().describe('Only strings in these files.'),
        stringIds: z.array(z.number().int().positive()).min(1).optional().describe('Only these strings.'),
        onlyMissing: z
          .boolean()
          .optional()
          .describe('Default true: only languages with no translation yet. False also returns translated strings, to redo them.'),
        limit: z.number().int().min(1).max(200).optional().describe('Items per call, 1 to 200, default 100.'),
      },
      annotations: { title: 'Prepare strings for you to translate', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    safe(
      async (args: { projectId: number; languages: string[]; fileNames?: string[]; stringIds?: number[]; onlyMissing?: boolean; limit?: number }) => {
        const { projectId: id, ...body } = args;
        return formatPrepare(await prepare(client, id, body));
      },
    ),
  );

  server.registerTool(
    'submit_translations',
    {
      title: 'Submit your translations',
      description:
        'Send back the translations you made for items from prepare_translation. LocIn checks each one ' +
        '(every ⟦n⟧ exactly once, ICU plural/select structure, untranslated text, maxLength, glossary), stores the ' +
        'ones that pass and returns the rejected ones with issue messages. text may keep the ⟦n⟧ tokens or have the ' +
        'real placeholders put back. No translation credits are charged. Send at most 200 translations per call. ' +
        'Fix and resubmit every rejected item, then call prepare_translation again while it reports remaining > 0. ' +
        'Calls POST /projects/:id/agent/submit. Scope: translate.',
      inputSchema: {
        projectId,
        sessionId: z.string().min(1).optional().describe('The sessionId from prepare_translation.'),
        agent: z.string().max(40).optional().describe('Your client name, e.g. "claude-code" or "cursor".'),
        model: z.string().max(80).optional().describe('Your own model id, e.g. "claude-opus-4-5".'),
        translations: z
          .array(
            z.object({
              stringId: z.number().int().positive(),
              language,
              text: z.string().min(1).describe('The translated text.'),
            }),
          )
          .min(1)
          .max(SUBMIT_MAX)
          .describe('One entry per string and language. Keep calls to 200 or fewer.'),
      },
      annotations: { title: 'Submit your translations', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    safe(
      async (args: {
        projectId: number;
        sessionId?: string;
        agent?: string;
        model?: string;
        translations: { stringId: number; language: string; text: string }[];
      }) => {
        const { projectId: id, ...body } = args;
        const res = unwrap<SubmitResponse>(await client.post(`/projects/${id}/agent/submit`, { body }), 'summary');
        return formatSubmit(res);
      },
    ),
  );

  server.registerPrompt(
    'translate-with-my-agent',
    {
      title: 'Translate with my agent',
      description: 'Translate the project\'s missing strings with your own model through LocIn, at no credit cost.',
      argsSchema: {
        languages: z.string().describe('Target languages, comma-separated, e.g. "de,fr,ja".'),
        fileNames: z.string().optional().describe('Only these files, comma-separated, e.g. "common,checkout".'),
        projectId: z.string().optional().describe('LocIn project ID. If empty, the agent finds it.'),
      },
    },
    ({ languages, fileNames, projectId: pid }) => {
      const langs = splitList(languages);
      const files = splitList(fileNames);
      const project = pid?.trim()
        ? `project ${pid.trim()}`
        : 'the LocIn project for this codebase (use projectId from .locin-cli.json if it exists, otherwise call list_projects and pick the matching one; ask me if unsure)';
      const text = [
        `Translate the missing strings of ${project} into ${langs.join(', ')} yourself, using the LocIn tools.` +
          (files.length ? ` Only the files ${files.join(', ')}.` : ''),
        NO_COST,
        '',
        LOOP,
        '',
        `Call prepare_translation with languages ${JSON.stringify(langs)}` +
          (files.length ? ` and fileNames ${JSON.stringify(files)}` : '') +
          '. Translate carefully: these strings ship in the product. When remaining is 0 and nothing is rejected, ' +
          'tell me how many translations were stored per language and list any warnings.',
      ].join('\n');
      return { messages: [{ role: 'user', content: { type: 'text', text } }] };
    },
  );
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
