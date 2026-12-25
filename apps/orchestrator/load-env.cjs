// PM2 preloads this in each new worker so retries pick up edits to .env.
// Resolve both packages here, even when pnpm disables dependency hoisting.
const { resolve } = require('node:path');
const { config } = require('dotenv');
const { expand } = require('dotenv-expand');

const { parsed } = config({ path: resolve(__dirname, '../../.env') });
if (parsed) expand({ parsed });
