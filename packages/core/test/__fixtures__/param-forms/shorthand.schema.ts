import { z } from 'zod';

/** Named `schema`, for the shorthand `@Body({ schema })`. */
export const schema = z.object({ color: z.enum(['red', 'blue']) });
