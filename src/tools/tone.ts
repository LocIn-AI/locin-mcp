import { z } from 'zod';
import { projectId, readOnly, safe, type ToolContext } from './shared.js';

const PROFILE_SHAPE =
  'Sections: formality {level: formal|semi-formal|casual|playful|serious}, personality {tone: playful|serious|' +
  'empathetic|straightforward, emoji_usage, humor_style: jokes|sarcasm|puns|none}, vocabulary {complexity: simple|' +
  'technical|sophisticated, slang_level: heavy|moderate|none, domain_terms[]}, sentence_structure {average_length: ' +
  'short|medium|long, contractions}, communication_style, cultural_notes, glossary [{source, target, notes?, when?, ' +
  'when_not?}], do_not_translate [{term, case_sensitive?}], language, maxLength.';

// One model call inside the request.
const LEARN_TIMEOUT_MS = 90_000;

export function registerToneTools({ server, client }: ToolContext) {
  server.registerTool(
    'learn_writing_style',
    {
      title: 'Learn writing style',
      description:
        'Learn how the user writes from samples of their own text (posts, emails, docs, their side of a chat) and ' +
        'return it as a tone-profile patch: writing_style {voice, sentence_length, formality, vocabulary, do[], ' +
        'dont[], examples[]} plus formality, vocabulary and sentence settings. Send only text the user wrote ' +
        'themselves, at least 200 characters; the first 40,000 are analyzed and the text is not stored. With apply: ' +
        'false (the default) nothing is saved, so show the patch to the user first. With apply: true the patch is ' +
        'merged into the project\'s tone profile, which every later translation follows. ' +
        'Calls POST /tone-profile/:projectId/learn-from-writing, and PATCH /tone-profile/:projectId to apply. ' +
        'Scope: projects:write.',
      inputSchema: {
        projectId,
        text: z.string().min(200).max(200_000).describe('Writing samples by the user, as plain text.'),
        apply: z.boolean().default(false).describe('Save the learned style into the tone profile.'),
      },
      annotations: { title: 'Learn writing style', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    safe(async (args: { projectId: number; text: string; apply: boolean }, extra) => {
      const learned = await client.post<{ patch: Record<string, unknown>; analyzedChars: number }>(
        `/tone-profile/${args.projectId}/learn-from-writing`,
        { body: { text: args.text }, timeoutMs: LEARN_TIMEOUT_MS, signal: extra.signal },
      );
      if (args.apply) await client.patch(`/tone-profile/${args.projectId}`, { body: { profile: learned.patch } });
      return {
        ...learned,
        applied: args.apply,
        note: args.apply ? undefined : 'Not saved. Call again with apply: true, or pass the patch to update_tone_profile.',
      };
    }),
  );

  server.registerTool(
    'get_tone_profile',
    {
      title: 'Get tone profile',
      description:
        'Get the project\'s tone profile: the voice, formality, glossary and do-not-translate terms that every ' +
        'machine translation follows. Returns null when the project never had one. ' +
        'Calls GET /tone-profile/:projectId. Scope: projects:read.',
      inputSchema: { projectId },
      annotations: { title: 'Get tone profile', ...readOnly },
    },
    safe(async (args: { projectId: number }) => {
      const profile = await client.get(`/tone-profile/${args.projectId}`);
      return profile ?? 'This project has no tone profile yet. update_tone_profile starts one from the default profile.';
    }),
  );

  server.registerTool(
    'update_tone_profile',
    {
      title: 'Update tone profile',
      description:
        'Change part of the project\'s tone profile. What you send is deep-merged into the stored profile (or into ' +
        'the default one if there is none): objects merge key by key, but arrays such as glossary and ' +
        'do_not_translate replace the stored array whole, so send the complete list (read it with get_tone_profile ' +
        'first). LocIn does not validate the merged result, so use the documented values. ' +
        `${PROFILE_SHAPE} Calls PATCH /tone-profile/:projectId. Scope: projects:write.`,
      inputSchema: {
        projectId,
        profile: z
          .record(z.string(), z.unknown())
          .describe('Any part of a tone profile, e.g. {"formality": {"level": "formal"}}.'),
      },
      annotations: { title: 'Update tone profile', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    safe(async (args: { projectId: number; profile: Record<string, unknown> }) =>
      client.patch(`/tone-profile/${args.projectId}`, { body: { profile: args.profile } }),
    ),
  );
}
