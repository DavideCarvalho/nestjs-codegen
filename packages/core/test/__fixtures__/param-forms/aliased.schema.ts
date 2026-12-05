import { z } from 'zod';

const localTagBody = z.object({ tag: z.string().min(1, 'Tag is required') });

/** Exported only under another name. */
export { localTagBody as tagBody };
