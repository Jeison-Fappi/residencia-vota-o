import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';

test('Vercel explicitly serves root static files and leaves /api to the function router', async () => {
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.equal(config.framework, null);
  assert.equal(config.outputDirectory, '.');
  assert.equal(config.rewrites, undefined);
  await Promise.all(['index.html', 'app.js', 'styles.css', 'banner.webp', 'api/[[...route]].js'].map(path => access(new URL(`../${path}`, import.meta.url))));
  await assert.rejects(access(new URL('../public', import.meta.url)));
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /href="\/styles\.css"/);
  assert.match(html, /src="\/app\.js"/);
  assert.match(html, /src="\/banner\.webp"/);
});

test('deployment setup uses only documented environment variable names and no committed credentials', async () => {
  const expected = ['GOOGLE_SHEET_ID', 'GOOGLE_SERVICE_ACCOUNT_JSON', 'ADMIN_PASSWORD', 'SESSION_SECRET', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'];
  const example = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
  for (const name of expected) assert.match(example, new RegExp(`^${name}=`, 'm'));
  assert.doesNotMatch(example, /"private_key"\s*:\s*"[A-Za-z0-9/+=]{20}/);
});
