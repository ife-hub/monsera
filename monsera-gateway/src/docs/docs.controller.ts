import fs from 'node:fs';
import { Controller, Get, Header, NotFoundException, Param, StreamableFile } from '@nestjs/common';
import { DOCS_INIT, DOCS_PAGE, DOCS_SPEC, docsAsset } from './docs';

/** GET /api/docs (page), /api/docs/spec (OpenAPI description) and the page's assets. See ./docs.ts. */
@Controller('api/docs')
export class DocsController {
  @Get()
  @Header('Content-Type', 'text/html; charset=utf-8')
  page() {
    return DOCS_PAGE;
  }

  @Get('spec')
  spec() {
    return DOCS_SPEC;
  }

  @Get('assets/init.js')
  @Header('Content-Type', 'application/javascript; charset=utf-8')
  init() {
    return DOCS_INIT;
  }

  @Get('assets/:file')
  @Header('Cache-Control', 'public, max-age=86400')
  asset(@Param('file') file: string) {
    const found = docsAsset(file);
    if (!found) throw new NotFoundException();
    return new StreamableFile(fs.createReadStream(found.filePath), { type: found.type });
  }
}
