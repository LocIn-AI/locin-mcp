import { z } from 'zod';
import { LocinApiError } from '../client.js';
import { describeError, ToolInputError } from '../errors.js';
import { jobId, language, projectId, readOnly, safe, type Extra, type ToolContext } from './shared.js';

interface Job {
  id: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  progress?: { current: number; total: number };
  [key: string]: unknown;
}

const POLL_INTERVAL_MS = 3000;
const SYNC_TRANSLATE_TIMEOUT_MS = 180_000;

const waitArgs = {
  wait: z
    .boolean()
    .default(true)
    .describe('Poll the job until it is completed or failed (needs the jobs:read scope). Set false to return the jobId at once.'),
  timeoutSeconds: z
    .number()
    .int()
    .min(5)
    .max(900)
    .default(120)
    .describe('How long to wait before returning the job as still running. 5 to 900, default 120.'),
};

/**
 * Polls GET /jobs/:jobId until the job finishes, the timeout passes or the client cancels.
 * Sends MCP progress notifications when the client asked for them.
 */
async function waitForJob(ctx: ToolContext, id: string, timeoutSeconds: number, extra: Extra) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  const progressToken = extra._meta?.progressToken;
  let job: Job | undefined;
  for (;;) {
    try {
      job = await ctx.client.get<Job>(`/jobs/${id}`, { signal: extra.signal });
    } catch (err) {
      if (err instanceof LocinApiError && err.status === 403) {
        return {
          jobId: id,
          status: 'unknown',
          note: `The job started, but it could not be polled: ${describeError(err)}`,
        };
      }
      throw err;
    }
    if (progressToken !== undefined && job.progress) {
      await extra
        .sendNotification({
          method: 'notifications/progress',
          params: {
            progressToken,
            progress: job.progress.current,
            total: job.progress.total,
            message: `Job ${job.status}`,
          },
        })
        .catch(() => undefined);
    }
    if (job.status === 'completed' || job.status === 'failed') break;
    if (Date.now() + POLL_INTERVAL_MS > deadline || extra.signal.aborted) {
      return {
        ...job,
        jobId: id,
        timedOut: true,
        note: `Still ${job.status} after ${timeoutSeconds} seconds. Call get_job with this jobId later.`,
      };
    }
    await ctx.sleep(POLL_INTERVAL_MS);
  }
  return {
    ...job,
    jobId: id,
    note:
      job.status === 'failed'
        ? 'The job failed. retry_job redoes only the translations it did not produce.'
        : 'Done. Use list_strings or export_project to read the translations.',
  };
}

export function registerTranslateTools(ctx: ToolContext) {
  const { server, client } = ctx;

  server.registerTool(
    'translate_strings',
    {
      title: 'Translate strings (batch job)',
      description:
        'Machine-translate strings with LocIn\'s model, following the project\'s tone profile and glossary. Give either ' +
        'stringIds or fileNames (every string in those files), plus target languages. Starts a job and, by default, ' +
        'waits for it and returns the final job state; on timeout it returns the jobId for get_job. ' +
        'Results are saved to the project. Costs plan usage: each string x language is one translation ' +
        '(Free: 200 translations in total; prepaid: one credit each, at most 10 target languages). Limits are checked ' +
        'for the whole job before it starts and over-limit requests fail with 403. Use skipTranslated to avoid ' +
        'paying again for existing translations. ' +
        'Calls POST /projects/:id/translate/batch, then GET /jobs/:jobId. Scopes: translate (and jobs:read to wait).',
      inputSchema: {
        projectId,
        languages: z.array(language).min(1).describe('Target languages. A file\'s own source language is rejected.'),
        stringIds: z.array(z.number().int().positive()).min(1).optional().describe('Translate these strings.'),
        fileNames: z.array(z.string().min(1)).min(1).optional().describe('Translate every string in these files.'),
        skipTranslated: z.boolean().optional().describe('Skip strings that already have a translation in a target language.'),
        skipTranslatedLanguages: z
          .array(language)
          .optional()
          .describe('Skip existing translations only in these languages.'),
        ...waitArgs,
      },
      annotations: { title: 'Translate strings (batch job)', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    safe(
      async (
        args: {
          projectId: number;
          languages: string[];
          stringIds?: number[];
          fileNames?: string[];
          skipTranslated?: boolean;
          skipTranslatedLanguages?: string[];
          wait: boolean;
          timeoutSeconds: number;
        },
        extra,
      ) => {
        const hasIds = !!args.stringIds?.length;
        const hasFiles = !!args.fileNames?.length;
        if (hasIds === hasFiles) {
          throw new ToolInputError(
            'Give exactly one of stringIds or fileNames. To translate a whole project, pass every file name from get_project.',
          );
        }
        const { jobId: id } = await client.post<{ jobId: string }>(`/projects/${args.projectId}/translate/batch`, {
          body: {
            languages: args.languages,
            stringIds: args.stringIds,
            fileNames: args.fileNames,
            skipTranslated: args.skipTranslated,
            skipTranslatedLanguages: args.skipTranslatedLanguages,
          },
        });
        if (!args.wait) return { jobId: id, status: 'started', note: 'Call get_job with this jobId to follow it.' };
        return waitForJob(ctx, id, args.timeoutSeconds, extra);
      },
    ),
  );

  server.registerTool(
    'translate_one_string',
    {
      title: 'Translate one string now',
      description:
        'Translate a single existing string into one or more languages and get the translations back in the ' +
        'response, each with a confidence and a tone check. Results are saved to the string; a tone score of 0.8 or ' +
        'more marks them verified. It translates a string already in the project (by stringId), not free text. ' +
        'Costs plan usage: one translation (or one token) per language; over-limit requests fail with 403. ' +
        'Calls POST /translate. Scope: translate.',
      inputSchema: {
        projectId,
        stringId: z.number().int().positive().describe('String ID, from list_strings or get_string.'),
        languages: z.array(language).min(1).describe('Target languages. The string\'s source language is rejected.'),
        skipTranslated: z.boolean().optional().describe('Skip languages that already have a translation.'),
      },
      annotations: { title: 'Translate one string now', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    safe(async (args: { projectId: number; stringId: number; languages: string[]; skipTranslated?: boolean }, extra) =>
      client.post('/translate', {
        body: {
          projectId: args.projectId,
          stringId: args.stringId,
          targetLanguages: args.languages,
          skipTranslated: args.skipTranslated,
        },
        timeoutMs: SYNC_TRANSLATE_TIMEOUT_MS,
        signal: extra.signal,
      }),
    ),
  );

  server.registerTool(
    'get_job',
    {
      title: 'Get job',
      description:
        'Get the state of a translation job: status (pending, processing, completed, failed), progress, ' +
        'languages and the number of translations it produced. Calls GET /jobs/:jobId. Scope: jobs:read.',
      inputSchema: { jobId },
      annotations: { title: 'Get job', ...readOnly },
    },
    safe(async (args: { jobId: string }) => client.get(`/jobs/${args.jobId}`)),
  );

  server.registerTool(
    'list_jobs',
    {
      title: 'List jobs',
      description:
        'List active and recent translation jobs, optionally for one project, status or target language. ' +
        'Calls GET /jobs. Scope: jobs:read.',
      inputSchema: {
        projectId: projectId.optional(),
        status: z.enum(['pending', 'processing', 'completed', 'failed']).optional(),
        language: language.optional(),
      },
      annotations: { title: 'List jobs', ...readOnly },
    },
    safe(async (args: { projectId?: number; status?: string; language?: string }) =>
      client.get('/jobs', { query: args }),
    ),
  );

  server.registerTool(
    'retry_job',
    {
      title: 'Retry failed job',
      description:
        'Retry a failed translation job. LocIn starts a new job with the same project, scope and languages that ' +
        'skips translations that already exist, so only the missing ones are redone and charged. Only failed jobs ' +
        'can be retried (others get 400). By default waits for the new job like translate_strings. ' +
        'Calls POST /translate/jobs/:jobId/retry, then GET /jobs/:jobId. Scopes: translate (and jobs:read to wait).',
      inputSchema: { jobId, ...waitArgs },
      annotations: { title: 'Retry failed job', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    safe(async (args: { jobId: string; wait: boolean; timeoutSeconds: number }, extra) => {
      const { jobId: id } = await client.post<{ jobId: string }>(`/translate/jobs/${args.jobId}/retry`);
      if (!args.wait) return { jobId: id, status: 'started', retriedJobId: args.jobId };
      return { retriedJobId: args.jobId, ...(await waitForJob(ctx, id, args.timeoutSeconds, extra)) };
    }),
  );
}
