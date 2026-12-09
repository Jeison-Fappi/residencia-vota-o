import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../api/[[...route]].js';
import { LocalRedis, LocalSheets } from '../scripts/local-adapters.js';

process.env.SESSION_SECRET = 'local-dev-test-secret-with-at-least-32-characters';
process.env.ADMIN_PASSWORD = 'password-from-env-file';

test('local demo runs register, candidate selection, and vote without Google or Upstash credentials', async () => {
  const db = new LocalSheets();
  const redis = new LocalRedis();
  const handler = createHandler({ db, getRedis: () => redis });
  let requestId = 0;

  async function request(route, data) {
    const response = {
      statusCode: 200,
      headers: {},
      payload: undefined,
      status(code) { this.statusCode = code; return this; },
      setHeader(name, value) { this.headers[name] = value; return this; },
      json(payload) { this.payload = payload; return this; },
      end() { return this; }
    };
    await handler({
      url: `/api/${route}`, method: data ? 'POST' : 'GET', body: data,
      headers: { 'x-forwarded-for': `local-test-${++requestId}` }
    }, response);
    return response;
  }

  const ana = await request('register', { name: 'Ana Silva', classCode: 'SQE1' });
  const bruno = await request('register', { name: 'Bruno Santos', classCode: 'SQE1' });
  assert.equal(ana.statusCode, 200, JSON.stringify(ana.payload));
  assert.equal(bruno.statusCode, 200, JSON.stringify(bruno.payload));

  const candidates = await request('candidates', { code: ana.payload.code });
  assert.equal(candidates.statusCode, 200);
  const candidate = candidates.payload.candidates.find(item => item.name === 'Bruno Santos');
  assert.ok(candidate);

  const vote = await request('vote', {
    code: ana.payload.code,
    candidateId: candidate.id,
    challenge: candidates.payload.challenge
  });
  assert.equal(vote.statusCode, 200);
  assert.equal((await db.read('Votos'))[0].quantidade, 1);
  assert.equal((await db.read('Alunos')).find(item => item.nome === 'Ana Silva').codigo_utilizado, true);

  const admin = await request('admin/login', { password: 'password-from-env-file' });
  assert.equal(admin.statusCode, 200);

  const duplicate = await request('vote', {
    code: ana.payload.code,
    candidateId: candidate.id,
    challenge: candidates.payload.challenge
  });
  assert.equal(duplicate.statusCode, 409);
});
