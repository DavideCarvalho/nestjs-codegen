import { z } from 'zod';

const defaultBody = z.object({ title: z.string() });

/** Only a default export: forms.ts names it nowhere, so it is left out with a warning. */
export default defaultBody;
