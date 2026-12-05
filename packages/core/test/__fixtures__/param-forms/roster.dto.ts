import { z } from 'zod';

/** Browser-safe: imports nothing but zod, so the generated forms.ts can re-export from it. */
export const MAX_NAME_CHARS = 255;

export const rosterPerson = z.object({
  name: z.string().trim().min(1, 'Name is required').max(MAX_NAME_CHARS),
  email: z
    .string()
    .transform((email) => email.trim().toLowerCase())
    .pipe(z.string().email('Not a valid email')),
});

/** Each email once; a repeat is flagged on its own row. */
export const rosterPeople = z.array(rosterPerson).superRefine((people, ctx) => {
  const seen = new Set<string>();
  people.forEach((person, index) => {
    if (seen.has(person.email)) {
      ctx.addIssue({
        code: 'custom',
        message: 'This email is already in the list',
        path: [index, 'email'],
      });
      return;
    }
    seen.add(person.email);
  });
});

export const onboardCompanyBody = z.object({
  name: z.string().trim().min(1, 'Company name is required').max(MAX_NAME_CHARS),
  people: rosterPeople.default([]),
});

export const addCompanyPeopleBody = z.object({
  people: rosterPeople.refine((people) => people.length > 0, 'Add at least one person'),
});

export const listCompaniesQuery = z.object({
  search: z.string().trim().optional(),
});

export const companyContract = {
  update: z.object({ active: z.boolean() }),
};

/** Named like the export forms.ts gives the `rename` route, so the import is aliased. */
export const RenameBodySchema = z.object({ name: z.string().min(1) });
