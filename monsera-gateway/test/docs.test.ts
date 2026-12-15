import fs from 'node:fs';
import express from 'express';
import request from 'supertest';
import { DOCS_INIT, DOCS_PAGE, DOCS_SPEC, docsAsset } from '../src/docs/docs';
import { createProxy } from '../src/proxy/proxy';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const apiDocs = require('../scripts/api-docs.js');

// Nest is ES-module only and does not load under this Jest setup, so these
// test the docs content (src/docs/docs.ts) and that the proxy leaves
// /api/docs to the gateway. DocsController is a thin wrapper over them.
describe('API documentation at the addresses monsera-backend used', () => {
  it('the page loads Swagger UI and points it at /api/docs/spec', () => {
    expect(DOCS_PAGE).toContain('<div id="swagger-ui">');
    expect(DOCS_PAGE).toContain('/api/docs/assets/swagger-ui.css');
    expect(DOCS_PAGE).toContain('/api/docs/assets/swagger-ui-bundle.js');
    expect(DOCS_INIT).toContain("url: '/api/docs/spec'");
  });

  it('the description covers the six partner routes monsera-backend documented', () => {
    expect(DOCS_SPEC.openapi).toBe('3.0.0');
    expect(Object.keys(DOCS_SPEC.paths).sort()).toEqual([
      '/api/auth/login',
      '/api/obligations/suspensions',
      '/api/partners/vends',
      '/api/partners/vends/batch',
      '/api/transactions/credit',
      '/api/transactions/debit',
    ]);
    expect(Object.keys(DOCS_SPEC.components.securitySchemes).sort()).toEqual(['apiKeyAuth', 'bearerAuth']);
  });

  it('serves only Swagger UI’s own two files as assets, and they exist', () => {
    for (const file of ['swagger-ui.css', 'swagger-ui-bundle.js']) {
      const found = docsAsset(file)!;
      expect(found).not.toBeNull();
      expect(fs.statSync(found.filePath).size).toBeGreaterThan(1000);
    }
    for (const file of ['package.json', '../package.json', 'index.js', 'constructor', '__proto__']) {
      expect(docsAsset(file)).toBeNull();
    }
  });

  it('the proxy leaves /api/docs to the gateway, without asking for a token', async () => {
    Object.assign(process.env, { JWT_SECRET: 's', ADMIN_URL: 'http://127.0.0.1:9' });
    const app = express();
    app.use(createProxy(null));
    app.use((req, res) => void res.status(299).send(`gateway:${req.path}`)); // reached only if the proxy passed it on
    for (const url of ['/api/docs', '/api/docs/spec', '/api/docs/assets/swagger-ui.css']) {
      const res = await request(app).get(url);
      expect(res.status).toBe(299);
    }
  });
});

const fullCheckout = apiDocs.sourcesPresent();
(fullCheckout ? it : it.skip)('the committed description matches the routes’ @swagger comments (run `npm run docs:build` if not)', () => {
  expect(fs.readFileSync(apiDocs.OUT, 'utf8')).toBe(apiDocs.render(apiDocs.buildSpec()));
});
