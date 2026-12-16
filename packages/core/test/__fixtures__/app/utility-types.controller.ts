import { Body, Controller, Post } from '@nestjs/common';

interface TriggerBody {
  name: string;
  payload?: Record<string, unknown>;
}

@Controller('/api/triggers')
export class UtilityTypesController {
  @Post()
  trigger(@Body() _body: TriggerBody): Promise<Record<string, unknown>> {
    return {} as any;
  }
}
