import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  RenameBodySchema,
  addCompanyPeopleBody as addPeopleBody,
  companyContract,
  listCompaniesQuery,
  onboardCompanyBody,
} from './roster.dto';

/** Not exported: forms.ts cannot import it. */
const noteBody = z.object({ note: z.string() });

/** Exported, but from a controller file, which the browser must not load. */
export const archiveBody = z.object({ reason: z.string() });

/** NestJS 12: each schema rides on the decorator's options. */
@Controller('companies')
export class CompaniesController {
  @Post()
  onboard(@Body({ schema: onboardCompanyBody }) body: z.infer<typeof onboardCompanyBody>) {
    return body;
  }

  @Post(':id/people')
  addPeople(
    @Param('id') id: string,
    @Body({ schema: addPeopleBody }) body: z.infer<typeof addPeopleBody>,
  ) {
    return { id, body };
  }

  @Get()
  list(@Query({ schema: listCompaniesQuery }) query: z.infer<typeof listCompaniesQuery>) {
    return query;
  }

  @Patch(':id')
  update(@Body({ schema: companyContract.update }) body: { active: boolean }) {
    return body;
  }

  @Post(':id/rename')
  rename(@Body({ schema: RenameBodySchema }) body: z.infer<typeof RenameBodySchema>) {
    return body;
  }

  @Post(':id/notes')
  note(@Body({ schema: noteBody }) body: z.infer<typeof noteBody>) {
    return body;
  }

  @Post(':id/archive')
  archive(@Body({ schema: archiveBody }) body: z.infer<typeof archiveBody>) {
    return body;
  }

  @Post(':id/inline')
  inline(@Body({ schema: z.object({ ok: z.boolean() }) }) body: { ok: boolean }) {
    return body;
  }
}
