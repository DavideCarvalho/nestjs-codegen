import { Body, Controller, Post } from '@nestjs/common';
import type { z } from 'zod';
import { labelBody } from './barrel';
import defaultBody from './default-body.schema';
import * as roster from './roster.dto';
import { schema } from './shorthand.schema';

/** The ways a schema can be named on the decorator. */
@Controller('extras')
export class ExtrasController {
  /** Shorthand `{ schema }`. */
  @Post('shorthand')
  shorthand(@Body({ schema }) body: z.infer<typeof schema>) {
    return body;
  }

  /** Through a barrel that renames a module's aliased export. */
  @Post('labelled')
  labelled(@Body({ schema: labelBody }) body: z.infer<typeof labelBody>) {
    return body;
  }

  /** Through a namespace import. */
  @Post('person')
  person(@Body({ schema: roster.rosterPerson }) body: z.input<typeof roster.rosterPerson>) {
    return body;
  }

  /** Only a default export. */
  @Post('defaulted')
  defaulted(@Body({ schema: defaultBody }) body: z.infer<typeof defaultBody>) {
    return body;
  }

  /** A call on a named schema builds a new one: nothing to import, like an inline schema. */
  @Post('extended')
  extended(
    @Body({ schema: roster.rosterPerson.extend({ age: roster.rosterPerson.shape.name }) })
    body: { age: string },
  ) {
    return body;
  }
}
