import path from 'node:path';
import { openApiSpec } from './openapi.generated';

/**
 * The partner API documentation, at the addresses monsera-backend used:
 *   GET /api/docs        browsable page (Swagger UI)
 *   GET /api/docs/spec   the OpenAPI 3.0 description it shows
 * Public, like the old app's. The description is built from the routes'
 * @swagger comments by scripts/api-docs.js. Served by DocsController; kept
 * free of Nest imports so it can be tested directly.
 */
export const DOCS_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Monsera API</title>
  <link rel="stylesheet" href="/api/docs/assets/swagger-ui.css">
  <style>body { margin: 0; background: #fff; }</style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="/api/docs/assets/swagger-ui-bundle.js"></script>
  <script src="/api/docs/assets/init.js"></script>
</body>
</html>
`;

export const DOCS_INIT = `window.ui = SwaggerUIBundle({ url: '/api/docs/spec', dom_id: '#swagger-ui', deepLinking: true });\n`;

export const DOCS_SPEC = openApiSpec;

/** Swagger UI's files (the swagger-ui-dist package). */
const SWAGGER_UI_DIR = path.dirname(require.resolve('swagger-ui-dist/package.json'));

/** The only files the page loads, and their content types. */
const ASSETS: Record<string, string> = {
  'swagger-ui.css': 'text/css; charset=utf-8',
  'swagger-ui-bundle.js': 'application/javascript; charset=utf-8',
};

/** Where an asset lives on disk and its type, or null for anything else. */
export function docsAsset(file: string): { filePath: string; type: string } | null {
  const type = Object.prototype.hasOwnProperty.call(ASSETS, file) ? ASSETS[file] : undefined;
  return type ? { filePath: path.join(SWAGGER_UI_DIR, file), type } : null;
}
