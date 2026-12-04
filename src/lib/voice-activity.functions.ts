import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';

/** Public source activity only; never returns a person's Fedizen data. */
export const getVoiceActivity = createServerFn({ method: 'GET' })
  .inputValidator(d => z.object({
    handles: z.array(z.string().min(3).max(255)).min(1).max(12),
  }).strict().parse(d))
  .handler(async ({ data }) => {
    const { activityEvidenceForCandidates } = await import('./voice-activity.server');
    return activityEvidenceForCandidates(data.handles);
  });
