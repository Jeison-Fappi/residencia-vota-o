import { read, append, batchUpdateCells } from '../lib/sheets.js';
import { CLASSES, CLASS_MAP } from '../lib/config.js';
import { sha256, normalizeCode, makeCode, signSession, verifySession, required } from '../lib/security.js';
import { Redis } from '@upstash/redis';
import { randomUUID, timingSafeEqual } from 'node:crypto';

const LOCK_KEY = 'residencia-votacao:write-lock';
const LOCK_TTL_MS = 90_000;
const json = (res, status, data) => res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').json(data);
const body = req => req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
const active = value => value === true || String(value).toLowerCase() === 'true' || String(value) === '1';
const normName = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().replace(/\s+/g, ' ');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const badRequest = message => { throw new HttpError(400, message); };
const limitError = message => { throw new HttpError(429, message); };

function clientKey(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const ip = (Array.isArray(forwarded) ? forwarded.at(-1) : String(forwarded || '').split(',').at(-1)).trim() || 'unknown';
  return sha256(ip).slice(0, 24);
}

function findByCodeHash(students, expectedHash) {
  const expected = Buffer.from(expectedHash);
  let match = null;
  let index = -1;
  students.forEach((student, studentIndex) => {
    const stored = Buffer.from(String(student.codigo_hash || ''));
    const equal = stored.length === expected.length && timingSafeEqual(stored, expected);
    if (equal) { match = student; index = studentIndex; }
  });
  return { student: match, index };
}

export function createHandler(deps = {}) {
  const db = { read, append, batchUpdateCells, ...deps.db };
  const getRedis = deps.getRedis || (() => Redis.fromEnv());
  const now = deps.now || (() => Date.now());
  const codeGenerator = deps.makeCode || makeCode;
  const idGenerator = deps.randomUUID || randomUUID;
  const env = deps.env || process.env;
  async function uniqueCode(students) {
    const existing = new Set(students.map(student => student.codigo_hash || student.hash).filter(Boolean));
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = codeGenerator();
      if (!existing.has(sha256(normalizeCode(code)))) return code;
    }
    throw new HttpError(503, 'Não foi possível gerar um código único. Tente novamente.');
  }
  const requireValue = name => {
    const value = env[name];
    if (!value) throw new HttpError(503, `Serviço temporariamente indisponível (${name}).`);
    if (name === 'SESSION_SECRET' && value.length < 32) throw new HttpError(503, 'SESSION_SECRET deve ter pelo menos 32 caracteres.');
    return value;
  };
  function requireRuntimeConfiguration({ sheets = false, redis = false, session = false, admin = false } = {}) {
    const names = [
      ...(sheets && !deps.db ? ['GOOGLE_SHEET_ID', 'GOOGLE_SERVICE_ACCOUNT_JSON'] : []),
      ...(redis && !deps.getRedis ? ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'] : []),
      ...(session ? ['SESSION_SECRET'] : []),
      ...(admin ? ['ADMIN_PASSWORD'] : [])
    ];
    const missing = names.filter(name => !env[name]);
    if (missing.length) throw new HttpError(503, `Configuração ausente no servidor: ${missing.join(', ')}. No computador, preencha o arquivo .env.local a partir do .env.example.`);
    if (session && String(env.SESSION_SECRET).length < 32) throw new HttpError(503, 'SESSION_SECRET deve ter pelo menos 32 caracteres.');
  }

  async function rateLimit(req, scope, max, windowSeconds) {
    const redis = getRedis();
    const key = `residencia-votacao:rate:${scope}:${clientKey(req)}`;
    const count = Number(await redis.eval(
      "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]); end; return n",
      [key], [windowSeconds]
    ));
    if (count > max) limitError('Muitas tentativas. Aguarde antes de tentar novamente.');
  }

  async function withLock(fn) {
    const redis = getRedis();
    const token = idGenerator();
    let acquired = false;
    for (let i = 0; i < 30; i++) {
      if (await redis.set(LOCK_KEY, token, { nx: true, px: LOCK_TTL_MS }) === 'OK') { acquired = true; break; }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    if (!acquired) limitError('Sistema ocupado. Tente novamente em alguns segundos.');
    try { return await fn(); }
    finally {
      // A Vercel encerra a função em até 30s; o TTL de 90s cobre a execução inteira
      // e uma função interrompida deixa o lock expirar. O compare-token evita unlock alheio.
      await redis.eval("if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end", [LOCK_KEY], [token]);
    }
  }

  function requireAdmin(req) {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const session = verifySession(token);
    if (!session?.admin) throw new HttpError(401, 'Sessão administrativa inválida ou expirada.');
    return session;
  }

  async function getVotes() { return db.read('Votos'); }
  async function getVoteTotal(classCode, votes) {
    return (votes || await getVotes()).filter(vote => vote.turma === classCode).reduce((sum, vote) => sum + Number(vote.quantidade || 0), 0);
  }
  async function getLimit(classCode) {
    return (await db.read('Configuracoes')).find(item => item.turma === classCode)?.limite_votos || 0;
  }
  async function recordVote(voter, voterRow, candidate, votes) {
    const existingIndex = votes.findIndex(vote => vote.turma === voter.turma && String(vote.candidato_id) === String(candidate.id));
    const requests = [{ range: `Alunos!G${voterRow}:G${voterRow}`, values: [[true]] }];
    if (existingIndex >= 0) {
      const row = existingIndex + 2;
      requests.push({ range: `Votos!C${row}:C${row}`, values: [[Number(votes[existingIndex].quantidade || 0) + 1]] });
    } else {
      const row = votes.length + 2;
      requests.push({ range: `Votos!A${row}:C${row}`, values: [[voter.turma, candidate.id, 1]] });
    }
    // Participation and the aggregate are submitted in one atomic Sheets batch.
    await db.batchUpdateCells(requests);
  }

  async function handler(req, res) {
    try {
      const route = String(req.url || '').split('?')[0].replace(/^\/api\/?/, '');
      if (req.method === 'OPTIONS') return res.status(204).end();
      if (route === 'health' && req.method === 'GET') return json(res, 200, { status: 'ok' });
      if (route === 'config' && req.method === 'GET') return json(res, 200, { classes: CLASSES });

      if (route === 'register' && req.method === 'POST') {
        requireRuntimeConfiguration({ sheets: true, redis: true });
        await rateLimit(req, 'register', 120, 3600);
        const { name, classCode } = body(req);
        const clean = String(name || '').trim().replace(/\s+/g, ' ');
        if (clean.length < 5 || clean.split(' ').length < 2 || clean.length > 80) badRequest('Informe seu nome completo.');
        if (!CLASS_MAP.has(classCode)) badRequest('Turma inválida.');
        const result = await withLock(async () => {
          const students = await db.read('Alunos');
          const exists = students.find(student => student.turma === classCode && normName(student.nome) === normName(clean));
          if (exists) {
            if (!active(exists.ativo)) throw new HttpError(403, 'Este cadastro está inativo. Procure a organização.');
            if (active(exists.codigo_utilizado)) throw new HttpError(409, 'Este participante já votou.');
            throw new HttpError(409, 'Este nome já está cadastrado. Acesse com o código que recebeu da organização.');
          }
          const votes = await getVotes();
          const [limit, total] = [Number(await getLimit(classCode)), await getVoteTotal(classCode, votes)];
          if (limit > 0 && total >= limit) throw new HttpError(409, 'A votação desta turma foi encerrada: limite de votos atingido.');
          const code = await uniqueCode(students);
          await db.append('Alunos', [[idGenerator(), clean, classCode, true, new Date(now()).toISOString(), sha256(normalizeCode(code)), false]]);
          return { code, name: clean, classCode, classLabel: CLASS_MAP.get(classCode) };
        });
        return json(res, 200, result);
      }

      if (route === 'candidates' && req.method === 'POST') {
        requireRuntimeConfiguration({ sheets: true, redis: true, session: true });
        await rateLimit(req, 'code', 300, 900);
        const { code } = body(req);
        if (!normalizeCode(code)) badRequest('Informe o código recebido.');
        const hash = sha256(normalizeCode(code));
        const students = await db.read('Alunos');
        const { student: voter } = findByCodeHash(students, hash);
        if (!active(voter?.ativo)) throw new HttpError(401, 'Código inválido.');
        if (active(voter.codigo_utilizado)) throw new HttpError(409, 'Este código já foi utilizado.');
        const [limit, total] = [Number(await getLimit(voter.turma)), await getVoteTotal(voter.turma)];
        if (limit > 0 && total >= limit) throw new HttpError(409, 'A votação desta turma foi encerrada: limite de votos atingido.');
        const candidates = students.filter(student => active(student.ativo) && student.turma === voter.turma && student.id !== voter.id).map(student => ({ id: student.id, name: student.nome }));
        requireValue('SESSION_SECRET');
        const challenge = signSession({ purpose: 'vote', voterId: voter.id }, 10 * 60 * 1000);
        return json(res, 200, { classCode: voter.turma, classLabel: CLASS_MAP.get(voter.turma), candidates, challenge });
      }

      if (route === 'vote' && req.method === 'POST') {
        requireRuntimeConfiguration({ sheets: true, redis: true, session: true });
        await rateLimit(req, 'vote', 300, 900);
        const { code, candidateId, challenge } = body(req);
        if (!normalizeCode(code) || !candidateId || !challenge) badRequest('Código, candidato e confirmação de acesso são obrigatórios.');
        const result = await withLock(async () => {
          const students = await db.read('Alunos');
          const { student: voter, index: voterIndex } = findByCodeHash(students, sha256(normalizeCode(code)));
          if (!voter || !active(voter.ativo)) throw new HttpError(401, 'Código inválido.');
          const votingChallenge = verifySession(challenge);
          if (votingChallenge?.purpose !== 'vote' || String(votingChallenge.voterId) !== String(voter.id)) throw new HttpError(401, 'A confirmação não corresponde ao código informado. Volte e informe seu código novamente.');
          if (active(voter.codigo_utilizado)) throw new HttpError(409, 'Este código já foi utilizado.');
          if (String(candidateId) === String(voter.id)) badRequest('Você não pode votar em si mesmo.');
          const candidate = students.find(student => String(student.id) === String(candidateId) && student.turma === voter.turma && active(student.ativo));
          if (!candidate) badRequest('Candidato inválido para sua turma.');
          const votes = await getVotes();
          const [limit, total] = [Number(await getLimit(voter.turma)), await getVoteTotal(voter.turma, votes)];
          if (limit > 0 && total >= limit) throw new HttpError(409, 'A votação desta turma atingiu o limite configurado.');
          await recordVote(voter, voterIndex + 2, candidate, votes);
          return { success: true };
        });
        return json(res, 200, result);
      }

      if (route === 'admin/login' && req.method === 'POST') {
        requireRuntimeConfiguration({ redis: true, session: true, admin: true });
        await rateLimit(req, 'admin-login', 8, 900);
        const { password } = body(req);
        if (String(password || '').length > 1024) throw new HttpError(401, 'Senha incorreta.');
        const expected = requireValue('ADMIN_PASSWORD');
        requireValue('SESSION_SECRET');
        const given = Buffer.from(sha256(String(password || '')));
        const wanted = Buffer.from(sha256(expected));
        if (!timingSafeEqual(given, wanted)) throw new HttpError(401, 'Senha incorreta.');
        return json(res, 200, { token: signSession({ admin: true }) });
      }

      if (route.startsWith('admin/')) {
        requireAdmin(req);
        if (route === 'admin/data' && req.method === 'GET') {
          requireRuntimeConfiguration({ sheets: true });
          const [students, votes, configs] = await Promise.all([db.read('Alunos'), getVotes(), db.read('Configuracoes')]);
          const participants = students.map(student => ({ id: student.id, name: student.nome, classCode: student.turma, classLabel: CLASS_MAP.get(student.turma) || 'Turma não identificada', voted: active(student.codigo_utilizado), active: active(student.ativo) }));
          const activeStudents = students.filter(student => active(student.ativo));
          const results = CLASSES.map(([code, label]) => {
            const config = configs.find(item => item.turma === code);
            const entries = votes.filter(vote => vote.turma === code).map(vote => ({ name: activeStudents.find(student => String(student.id) === String(vote.candidato_id))?.nome || 'Participante removido', count: Number(vote.quantidade || 0) })).sort((a, b) => b.count - a.count);
            return { code, label, total: entries.reduce((sum, item) => sum + item.count, 0), limit: Number(config?.limite_votos || 0), active: config ? active(config.ativa) : true, entries };
          });
          const current = participants.filter(student => student.active);
          return json(res, 200, { students: participants, results, summary: { participants: current.length, voted: current.filter(student => student.voted).length, pending: current.filter(student => !student.voted).length } });
        }
        if (route === 'admin/limits' && req.method === 'POST') {
          const { limits } = body(req);
          if (!limits || typeof limits !== 'object' || Array.isArray(limits)) badRequest('Informe os limites por turma.');
          await withLock(async () => {
            const configs = await db.read('Configuracoes');
            for (const [code] of CLASSES) {
              if (!(code in limits)) continue;
              const value = Number(limits[code]);
              if (!Number.isSafeInteger(value) || value < 0) badRequest(`Limite inválido para ${code}. Use 0 para ilimitado.`);
              const index = configs.findIndex(config => config.turma === code);
              if (index < 0) await db.append('Configuracoes', [[code, value, true]]);
              else await db.batchUpdateCells([{ range: `Configuracoes!B${index + 2}:B${index + 2}`, values: [[value]] }]);
            }
          });
          return json(res, 200, { success: true });
        }
        if (route === 'admin/import' && req.method === 'POST') {
          const { classCode, names } = body(req);
          if (!CLASS_MAP.has(classCode)) badRequest('Turma inválida.');
          if (String(names || '').length > 30_000) badRequest('A importação ultrapassou o limite de tamanho.');
          const lines = String(names || '').split(/\r?\n/).map(line => line.trim().replace(/\s+/g, ' ')).filter(Boolean);
          if (!lines.length || lines.length > 500) badRequest('Informe de 1 a 500 nomes por importação.');
          if (lines.some(name => name.length > 80 || name.split(' ').length < 2)) badRequest('Todos os participantes devem ter nome completo (até 80 caracteres).');
          const created = await withLock(async () => {
            const all = await db.read('Alunos');
            const seen = new Set(all.filter(student => student.turma === classCode).map(student => normName(student.nome)));
            const records = [];
            for (const name of lines) {
              const key = normName(name);
              if (seen.has(key)) continue;
              seen.add(key);
              const code = await uniqueCode(all.concat(records));
              records.push({ id: idGenerator(), name, classCode, code, hash: sha256(normalizeCode(code)) });
            }
            if (records.length) await db.append('Alunos', records.map(record => [record.id, record.name, classCode, true, new Date(now()).toISOString(), record.hash, false]));
            return records.map(({ name, code }) => ({ name, code }));
          });
          return json(res, 200, { created, imported: created.length });
        }
        if (route === 'admin/add' && req.method === 'POST') {
          const { name, classCode } = body(req);
          const clean = String(name || '').trim().replace(/\s+/g, ' ');
          if (!CLASS_MAP.has(classCode) || clean.length > 80 || clean.split(' ').length < 2) badRequest('Informe nome completo e turma.');
          const result = await withLock(async () => {
            const students = await db.read('Alunos');
            if (students.some(student => student.turma === classCode && normName(student.nome) === normName(clean))) throw new HttpError(409, 'Participante já cadastrado.');
            const code = await uniqueCode(students);
            await db.append('Alunos', [[idGenerator(), clean, classCode, true, new Date(now()).toISOString(), sha256(normalizeCode(code)), false]]);
            return { code, name: clean };
          });
          return json(res, 200, result);
        }
        if (route === 'admin/set-active' && req.method === 'POST') {
          const { id, isActive } = body(req);
          if (!id || typeof isActive !== 'boolean') badRequest('Informe o participante e a situação desejada.');
          await withLock(async () => {
            const students = await db.read('Alunos');
            const index = students.findIndex(student => String(student.id) === String(id));
            if (index < 0) throw new HttpError(404, 'Participante não encontrado.');
            await db.batchUpdateCells([{ range: `Alunos!D${index + 2}:D${index + 2}`, values: [[isActive]] }]);
          });
          return json(res, 200, { success: true });
        }
        if (route === 'admin/reset-votes' && req.method === 'POST') {
          if (body(req).confirmation !== 'ZERAR VOTOS') badRequest('Confirme a operação para continuar.');
          await withLock(async () => {
            const [students, votes] = await Promise.all([db.read('Alunos'), getVotes()]);
            const updates = students.map((_, index) => ({ range: `Alunos!G${index + 2}:G${index + 2}`, values: [[false]] }));
            if (votes.length) updates.push({ range: `Votos!A2:C${votes.length + 1}`, values: votes.map(() => ['', '', '']) });
            if (updates.length) await db.batchUpdateCells(updates);
          });
          return json(res, 200, { success: true });
        }
        if (route === 'admin/reset-all' && req.method === 'POST') {
          if (body(req).confirmation !== 'APAGAR TODOS OS CADASTROS') badRequest('Confirmação inválida.');
          await withLock(async () => {
            const [students, votes, codes] = await Promise.all([db.read('Alunos'), getVotes(), db.read('Codigos')]);
            const updates = [];
            if (students.length) updates.push({ range: `Alunos!A2:G${students.length + 1}`, values: students.map(() => ['', '', '', '', '', '', '']) });
            if (votes.length) updates.push({ range: `Votos!A2:C${votes.length + 1}`, values: votes.map(() => ['', '', '']) });
            if (codes.length) updates.push({ range: `Codigos!A2:E${codes.length + 1}`, values: codes.map(() => ['', '', '', '', '']) });
            if (updates.length) await db.batchUpdateCells(updates);
          });
          return json(res, 200, { success: true });
        }
      }
      return json(res, 404, { error: 'Rota não encontrada.' });
    } catch (error) {
      if (error instanceof HttpError) return json(res, error.status, { error: error.message });
      if (error?.message === 'GOOGLE_SERVICE_ACCOUNT_JSON deve conter um JSON válido da Service Account.') {
        return json(res, 503, { error: 'GOOGLE_SERVICE_ACCOUNT_JSON está em formato inválido. No .env, envolva todo o JSON em aspas simples, mantendo-o como um único valor; depois reinicie npm run dev.' });
      }
      if (error?.response?.status === 403) {
        return json(res, 503, { error: 'O Google Sheets recusou o acesso. Compartilhe a planilha com o e-mail da Service Account como Editor e confirme que a API Google Sheets está habilitada no projeto Google Cloud.' });
      }
      if (error?.response?.status === 401) {
        return json(res, 503, { error: 'O Google recusou a chave da Service Account. Gere uma chave válida e atualize GOOGLE_SERVICE_ACCOUNT_JSON no ambiente.' });
      }
      // Provider errors can contain identifiers, request details, or credential fragments.
      console.error('Request failed:', error?.name || 'Error');
      return json(res, 500, { error: 'Erro interno. Tente novamente mais tarde.' });
    }
  }

  return handler;
}

export default createHandler();
