import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../api/[[...route]].js';
import { planLegacyCodeMigration } from '../lib/sheets.js';
import { sha256, normalizeCode, makeCode, signSession } from '../lib/security.js';

process.env.ADMIN_PASSWORD = 'test-admin-password';
process.env.SESSION_SECRET = 'test-session-secret-that-is-at-least-32-characters';

const HEADERS = {
  Alunos: ['id', 'nome', 'turma', 'ativo', 'criado_em', 'codigo_hash', 'codigo_utilizado'],
  Votos: ['turma', 'candidato_id', 'quantidade'],
  Configuracoes: ['turma', 'limite_votos', 'ativa'],
  Codigos: ['codigo_hash', 'aluno_id', 'turma', 'ativo', 'utilizado']
};

class MemoryRedis {
  values = new Map();
  counts = new Map();
  async set(key, value, options) {
    if (options?.nx && this.values.has(key)) return null;
    this.values.set(key, value);
    return 'OK';
  }
  async eval(script, keys, args) {
    if (script.includes('INCR')) {
      const count = (this.counts.get(keys[0]) || 0) + 1;
      this.counts.set(keys[0], count);
      return count;
    }
    if (this.values.get(keys[0]) === args[0]) {
      this.values.delete(keys[0]);
      return 1;
    }
    return 0;
  }
}

function fixture(seed = {}) {
  const tables = Object.fromEntries(Object.keys(HEADERS).map(name => [name, structuredClone(seed[name] || [])]));
  const calls = [];
  const db = {
    async read(tab) { return structuredClone((tables[tab] || []).filter(row => Object.values(row).some(value => value !== '' && value !== null && value !== undefined))); },
    async append(tab, rows) {
      const columns = HEADERS[tab];
      for (const row of rows) tables[tab].push(Object.fromEntries(columns.map((column, i) => [column, row[i] ?? ''])));
    },
    async batchUpdateCells(requests) {
      calls.push(structuredClone(requests));
      await new Promise(resolve => setTimeout(resolve, 2));
      for (const { range, values } of requests) {
        const match = /^([A-Za-z]+)!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(range);
        assert.ok(match, `Unsupported test range: ${range}`);
        const [, tab, firstCol, firstRow, , lastRow] = match;
        const rowStart = Number(firstRow) - 2;
        const rowEnd = Number(lastRow || firstRow) - 2;
        const colStart = firstCol.charCodeAt(0) - 65;
        for (let rowIndex = rowStart; rowIndex <= rowEnd; rowIndex++) {
          if (!tables[tab][rowIndex]) tables[tab][rowIndex] = Object.fromEntries(HEADERS[tab].map(key => [key, '']));
          const row = values[rowIndex - rowStart] || [];
          row.forEach((value, offset) => { tables[tab][rowIndex][HEADERS[tab][colStart + offset]] = value; });
        }
      }
    }
  };
  const redis = new MemoryRedis();
  const handler = createHandler({ db, getRedis: () => redis, makeCode: (() => { let n = 0; return () => `TESTC-ODE${String(++n).padStart(3, '0')}`; })(), randomUUID: (() => { let n = 0; return () => `id-${++n}`; })() });
  let requestNumber = 0;
  async function request(path, { method = 'GET', data, headers = {} } = {}) {
    const normalizedHeaders = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
    const req = { url: `/api/${path}`, method, body: data, headers: { 'x-forwarded-for': `test-client-${++requestNumber}`, ...normalizedHeaders } };
    const response = {
      statusCode: 200, headers: {}, payload: undefined,
      status(code) { this.statusCode = code; return this; },
      setHeader(key, value) { this.headers[key] = value; return this; },
      json(payload) { this.payload = payload; return this; },
      end() { return this; }
    };
    await handler(req, response);
    return response;
  }
  return { request, tables, calls, redis };
}

const student = (id, name, turma, { active = true, used = false, code = `${id}-CODE` } = {}) => ({
  id, nome: name, turma, ativo: active, criado_em: new Date(0).toISOString(), codigo_hash: sha256(normalizeCode(code)), codigo_utilizado: used
});

test('code generation is secure-format and only hashes are stored', async () => {
  const code = makeCode();
  assert.match(code, /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
  const app = fixture();
  const response = await app.request('register', { method: 'POST', data: { name: 'Nova Pessoa', classCode: 'SQE1' } });
  assert.equal(response.statusCode, 200);
  assert.equal(app.tables.Alunos[0].codigo_hash, sha256(normalizeCode(response.payload.code)));
  assert.equal(Object.values(app.tables.Alunos[0]).includes(response.payload.code), false);
});

test('legacy codes retain hashes and used or disabled states without replacing existing hashes', () => {
  const students = [
    { id: '1', codigo_hash: '', ativo: true },
    { id: '2', codigo_hash: '', ativo: true },
    { id: '3', codigo_hash: 'existing', ativo: true }
  ];
  const oldCodes = [
    { aluno_id: '1', codigo_hash: 'legacy-one', ativo: 'TRUE', utilizado: 'TRUE' },
    { aluno_id: '2', codigo_hash: 'legacy-two', ativo: 'FALSE', utilizado: 'FALSE' },
    { aluno_id: '3', codigo_hash: 'legacy-three', ativo: 'FALSE', utilizado: 'FALSE' }
  ];
  const plan = planLegacyCodeMigration(students, oldCodes);
  assert.deepEqual(plan, [
    { range: 'Alunos!F2:G2', values: [['legacy-one', true]] },
    { range: 'Alunos!F3:G3', values: [['legacy-two', true]] },
    { range: 'Alunos!D3:D3', values: [[false]] },
    { range: 'Alunos!G4:G4', values: [[true]] },
    { range: 'Alunos!D4:D4', values: [[false]] }
  ]);
});

test('registration rejects duplicates and existing students can vote with issued codes', async () => {
  const known = student('voter', 'Ana Silva', 'SQE1', { code: 'KNOWN-CODE1' });
  const app = fixture({ Alunos: [known, student('peer', 'Bia Souza', 'SQE1')] });
  const duplicate = await app.request('register', { method: 'POST', data: { name: 'Ana Silva', classCode: 'SQE1' } });
  assert.equal(duplicate.statusCode, 409);
  assert.match(duplicate.payload.error, /código que recebeu/i);
  const candidates = await app.request('candidates', { method: 'POST', data: { code: 'KNOWN-CODE1' } });
  assert.equal(candidates.statusCode, 200);
  assert.deepEqual(candidates.payload.candidates.map(item => item.id), ['peer']);
  const vote = await app.request('vote', { method: 'POST', data: { code: 'KNOWN-CODE1', candidateId: 'peer', challenge: candidates.payload.challenge } });
  assert.equal(vote.statusCode, 200);
  assert.equal(app.tables.Alunos[0].codigo_utilizado, true);
  assert.equal(app.tables.Votos[0].candidato_id, 'peer');
  assert.equal(Object.hasOwn(app.tables.Votos[0], 'eleitor_id'), false);
  assert.equal(app.calls[0].length, 2, 'participation and aggregate are updated in one batch');
});

test('invalid code, inactive voter, self-vote and cross-class vote are rejected', async () => {
  const app = fixture({ Alunos: [student('v', 'Ana Silva', 'SQE1', { code: 'VALID-CODE1' }), student('peer', 'Bia Souza', 'SQE1'), student('other', 'Caio Lima', 'SQE2'), student('inactive', 'Dani Reis', 'SQE1', { active: false, code: 'INACT-CODE1' })] });
  const valid = (await app.request('candidates', { method: 'POST', data: { code: 'VALID-CODE1' } })).payload;
  assert.equal((await app.request('vote', { method: 'POST', data: { code: 'WRONG-CODE1', candidateId: 'peer', challenge: valid.challenge } })).statusCode, 401);
  assert.equal((await app.request('vote', { method: 'POST', data: { code: 'INACT-CODE1', candidateId: 'peer', challenge: signSession({ purpose: 'vote', voterId: 'inactive' }, 60000) } })).statusCode, 401);
  assert.equal((await app.request('vote', { method: 'POST', data: { code: 'VALID-CODE1', candidateId: 'v', challenge: valid.challenge } })).statusCode, 400);
  assert.equal((await app.request('vote', { method: 'POST', data: { code: 'VALID-CODE1', candidateId: 'other', challenge: valid.challenge } })).statusCode, 400);
  assert.equal((await app.request('vote', { method: 'POST', data: { code: 'VALID-CODE1', candidateId: 'peer', challenge: signSession({ purpose: 'vote', voterId: 'peer' }, 60000) } })).statusCode, 401);
});

test('a used code cannot vote twice and a class limit is enforced', async () => {
  const app = fixture({ Alunos: [student('v', 'Ana Silva', 'SQE1', { code: 'VALID-CODE1' }), student('peer', 'Bia Souza', 'SQE1')], Votos: [{ turma: 'SQE1', candidato_id: 'peer', quantidade: 1 }], Configuracoes: [{ turma: 'SQE1', limite_votos: 1, ativa: true }] });
  const challenge = signSession({ purpose: 'vote', voterId: 'v' }, 60000);
  const limit = await app.request('vote', { method: 'POST', data: { code: 'VALID-CODE1', candidateId: 'peer', challenge } });
  assert.equal(limit.statusCode, 409);
  app.tables.Votos[0].quantidade = 0;
  assert.equal((await app.request('vote', { method: 'POST', data: { code: 'VALID-CODE1', candidateId: 'peer', challenge } })).statusCode, 200);
  assert.equal((await app.request('vote', { method: 'POST', data: { code: 'VALID-CODE1', candidateId: 'peer', challenge } })).statusCode, 409);
});

test('simultaneous votes with one code result in exactly one count', async () => {
  const app = fixture({ Alunos: [student('v', 'Ana Silva', 'SQE1', { code: 'VALID-CODE1' }), student('peer', 'Bia Souza', 'SQE1')] });
  const challenge = (await app.request('candidates', { method: 'POST', data: { code: 'VALID-CODE1' } })).payload.challenge;
  const [first, second] = await Promise.all([
    app.request('vote', { method: 'POST', data: { code: 'VALID-CODE1', candidateId: 'peer', challenge } }),
    app.request('vote', { method: 'POST', data: { code: 'VALID-CODE1', candidateId: 'peer', challenge } })
  ]);
  assert.equal([first, second].filter(response => response.statusCode === 200).length, 1);
  assert.equal(app.tables.Votos.reduce((sum, row) => sum + Number(row.quantidade || 0), 0), 1);
});

test('admin login status, participant management, import, limits, results, and resets', async t => {
  const app = fixture({ Alunos: [student('v', 'Ana Silva', 'SQE1', { code: 'VALID-CODE1' }), student('peer', 'Bia Souza', 'SQE1')] });

  assert.equal((await app.request('admin/login', { method: 'POST', data: { password: 'wrong' } })).statusCode, 401);
  const login = await app.request('admin/login', { method: 'POST', data: { password: 'test-admin-password' } });
  assert.equal(login.statusCode, 200);
  const admin = { Authorization: `Bearer ${login.payload.token}` };
  assert.equal((await app.request('admin/data')).statusCode, 401);
  assert.equal((await app.request('admin/data', { headers: admin })).payload.students.length, 2);
  assert.equal((await app.request('admin/add', { method: 'POST', headers: admin, data: { name: 'Cris Lima', classCode: 'SQE1' } })).statusCode, 200);
  const imported = await app.request('admin/import', { method: 'POST', headers: admin, data: { classCode: 'SQE2', names: 'Duda Reis\nEva Souza' } });
  assert.equal(imported.payload.imported, 2);
  assert.equal(imported.payload.created.some(item => app.tables.Alunos.some(row => Object.values(row).includes(item.code))), false);
  assert.equal((await app.request('admin/limits', { method: 'POST', headers: admin, data: { limits: { SQE1: 1 } } })).statusCode, 200);
  assert.equal((await app.request('admin/set-active', { method: 'POST', headers: admin, data: { id: 'peer', isActive: false } })).statusCode, 200);
  const results = await app.request('admin/data', { headers: admin });
  assert.equal(results.payload.students.find(item => item.id === 'peer').active, false);
  assert.equal((await app.request('admin/reset-votes', { method: 'POST', headers: admin, data: {} })).statusCode, 400);
  assert.equal((await app.request('admin/reset-votes', { method: 'POST', headers: admin, data: { confirmation: 'ZERAR VOTOS' } })).statusCode, 200);
  assert.equal(app.tables.Alunos.find(row => row.id === 'v').codigo_utilizado, false);
  assert.equal((await app.request('admin/reset-all', { method: 'POST', headers: admin, data: { confirmation: 'wrong' } })).statusCode, 400);
  assert.equal((await app.request('admin/reset-all', { method: 'POST', headers: admin, data: { confirmation: 'APAGAR TODOS OS CADASTROS' } })).statusCode, 200);
  assert.equal(app.tables.Alunos.filter(row => row.id).length, 0);
});

test('rate limiting returns 429 and provider failures are sanitized as 500', async () => {
  const app = fixture();
  let final;
  for (let i = 0; i < 121; i++) final = await app.request('register', { method: 'POST', headers: { 'x-forwarded-for': 'single-abuser' }, data: { name: 'Pessoa Teste', classCode: 'SQE1' } });
  assert.equal(final.statusCode, 429);
  const broken = createHandler({
    env: {
      GOOGLE_SHEET_ID: 'test-sheet', GOOGLE_SERVICE_ACCOUNT_JSON: '{}',
      UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'test-token'
    },
    getRedis: () => ({ eval: async () => { throw new Error('GOOGLE_PRIVATE_KEY=secret'); } })
  });
  const response = {
    statusCode: 0,
    status(code) { this.statusCode = code; return this; },
    setHeader() { return this; },
    json(data) { this.data = data; return this; }
  };
  await broken({ url: '/api/register', method: 'POST', body: { name: 'Pessoa Teste', classCode: 'SQE1' }, headers: {} }, response);
  assert.equal(response.statusCode, 500);
  assert.doesNotMatch(response.data.error, /secret|GOOGLE_PRIVATE_KEY/i);
});
