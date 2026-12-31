import { Module } from '@nestjs/common';
import { HealthController } from './health/health.controller';
import { DocsController } from './docs/docs.controller';

/** The proxy itself is Express middleware (src/proxy/proxy.ts), mounted in main.ts. */
@Module({ controllers: [HealthController, DocsController] })
export class AppModule {}
