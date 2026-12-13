import { z } from 'zod';
import { projectId, readOnly, safe, type ToolContext } from './shared.js';

const PROFILE_SHAPE =
  'Sections: formality {level: formal|semi-formal|casual|playful|serious}, personality {tone: playful|serious|' +
  'empathetic|straightforward, emoji_usage, humor_style: jokes|sarcasm|puns|none}, vocabulary {complexity: simple|' +
  'technical|sophisticated, slang_level: heavy|moderate|none, domain_terms[]}, sentence_structure {average_length: ' +
  'short|medium|long, contractions}, communication_style, cultural_notes, glossary [{source, target, notes?, when?, ' +
  'when_not?}], do_not_translate [{term, case_sensitive?}], language, maxLength.';

export function registerToneTools({ server, client }: ToolContext) {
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
