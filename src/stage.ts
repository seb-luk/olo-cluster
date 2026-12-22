import { z } from 'zod';

/** The schema of a stage. */
export const StageSchema = z.enum(['draft', 'public', 'deprecated', 'removed']);

/**
 * Where a cluster or one of its values is in its lifecycle.
 *
 * - `draft`: saved, but not published yet
 * - `public`: published
 * - `deprecated`: published, and removed with the next version
 * - `removed`: part of an earlier version only
 */
export type Stage = z.infer<typeof StageSchema>;
