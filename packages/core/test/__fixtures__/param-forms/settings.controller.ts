import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { IsOptional, IsString } from 'class-validator';

class SettingsDto {
  @IsString()
  theme!: string;
}

class SettingsQueryDto {
  @IsOptional()
  @IsString()
  section?: string;
}

/** A class DTO next to the schema routes: still rendered through the IR. */
@Controller('settings')
export class SettingsController {
  @Post()
  save(@Body() body: SettingsDto) {
    return body;
  }

  /** Shares its method name with `companies.note`, whose schema is only a warning. */
  @Post('note')
  note(@Body() body: SettingsDto) {
    return body;
  }

  /** Shares its method name with `companies.list`, a param schema: this one keeps `List`. */
  @Get()
  list(@Query() query: SettingsQueryDto) {
    return query;
  }
}
