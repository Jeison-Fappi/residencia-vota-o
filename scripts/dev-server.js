import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import dotenv from 'dotenv';
import { LocalRedis, LocalSheets } from './local-adapters.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Load only settings the local server uses. Upstash is replaced with a process
// local Redis adapter below; valid Google credentials enable live Sheets mode.
const localSettings = {};
for (const filename of ['.env', '.env.local']) {
  try {
    const parsed = dotenv.parse(await readFile(path.join(root, filename)));
    for (const key of ['ADMIN_PASSWORD', 'SESSION_SECRET', 'GOOGLE_SHEET_ID', 'GOOGLE_SERVICE_ACCOUNT_JSON']) {
      if (parsed[key]) localSettings[key] = parsed[key];
    }
  } catch { /* optional local configuration */ }
}
for (const key of Object.keys(localSettings)) process.env[key] ||= localSettings[key];

const hasGoogleConfig = Boolean(process.env.GOOGLE_SHEET_ID || process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
let useGoogleSheets = false;
if (hasGoogleConfig) {
  if (!process.env.GOOGLE_SHEET_ID || !process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    throw new Error('Para usar o Google Sheets local, configure GOOGLE_SHEET_ID e GOOGLE_SERVICE_ACCOUNT_JSON no .env.');
  }
  let serviceAccount;
  try { serviceAccount = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON); }
  catch { throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON inválido. Envolva o JSON inteiro em aspas simples no .env.'); }
  if (serviceAccount.type !== 'service_account' || !serviceAccount.client_email || !serviceAccount.private_key) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON não contém os campos necessários de uma Service Account.');
  }
  useGoogleSheets = true;
}

const configuredAdminPassword = process.env.ADMIN_PASSWORD;
const adminPassword = configuredAdminPassword || randomBytes(12).toString('base64url');
process.env.ADMIN_PASSWORD = adminPassword;
process.env.SESSION_SECRET = process.env.SESSION_SECRET || randomBytes(32).toString('hex');

const { createHandler } = await import('../api/[[...route]].js');
const localRedis = new LocalRedis();
const localSheets = new LocalSheets();
// Redis is process-local. Use Sheets only when credentials are present/valid;
// otherwise the isolated in-memory database keeps the demo runnable.
const handlerDependencies = { getRedis: () => localRedis };
if (!useGoogleSheets) handlerDependencies.db = localSheets;
const apiHandler = createHandler(handlerDependencies);
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/banner.webp', ['banner.webp', 'image/webp']]
]);

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readRequestBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw Object.assign(new Error('Corpo da requisição muito grande.'), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('JSON inválido na requisição.'), { status: 400 }); }
}

const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') req.body = await readRequestBody(req);
      const response = {
        status(code) { res.statusCode = code; return response; },
        setHeader(name, value) { res.setHeader(name, value); return response; },
        json(data) { res.end(JSON.stringify(data)); return response; },
        end(data) { res.end(data); return response; }
      };
      await apiHandler(req, response);
    } catch (error) {
      sendJson(res, error.status || 500, { error: error.status ? error.message : 'Erro interno no servidor local.' });
    }
    return;
  }

  const file = staticFiles.get(pathname);
  if (!file || !['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  try {
    const contents = await readFile(path.join(root, file[0]));
    res.writeHead(200, { 'content-type': file[1], 'cache-control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : contents);
  } catch {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Unable to read local project file');
  }
});

const port = Number(process.env.PORT || 3000);
server.listen(port, '127.0.0.1', () => {
  console.log(`Aplicação local: http://localhost:${port}`);
  if (useGoogleSheets) console.log('Banco ativo: Google Sheets configurado em .env; cadastros e votos serão gravados na planilha.');
  else console.log('Modo demonstração: alunos, votos e limites ficam em memória e somem ao encerrar.');
  if (configuredAdminPassword) {
    console.log('Área Organização: usando ADMIN_PASSWORD do arquivo de ambiente.');
  } else {
    console.log(`Senha temporária de Organização desta sessão: ${adminPassword}`);
  }
  console.log('Upstash não é usado localmente. Ctrl+C para encerrar.');
});
