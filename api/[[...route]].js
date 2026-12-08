import { read, append, updateCell, batchUpdateCells, ensureSchema } from '../lib/sheets.js';
import { CLASSES, CLASS_MAP } from '../lib/config.js';
import { sha256, normalizeCode, makeCode, signSession, verifySession, required } from '../lib/security.js';
import { Redis } from '@upstash/redis';
import { randomUUID, randomBytes } from 'node:crypto';

const json = (res, status, data) => { res.status(status).setHeader('Content-Type','application/json; charset=utf-8').json(data); };
const body = req => req.body && typeof req.body === 'object' ? req.body : {};
const active = v => v === true || String(v).toLowerCase() === 'true' || String(v) === '1';
const lockKey = 'residencia-votacao:write-lock';
async function withLock(fn) {
  const redis = Redis.fromEnv();
  const token = randomBytes(24).toString('hex');
  let acquired = false;
  for (let i=0;i<30;i++) {
    const result = await redis.set(lockKey, token, { nx:true, px:300000 });
    if (result === 'OK') { acquired = true; break; }
    await new Promise(r => setTimeout(r, 150));
  }
  if (!acquired) throw new Error('Sistema ocupado. Tente novamente em alguns segundos.');
  try { return await fn(); }
  finally { await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", [lockKey], [token]); }
}
function requireAdmin(req) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i,'');
  const session = verifySession(token);
  if (!session?.admin) throw new Error('Sessão administrativa inválida ou expirada.');
  return session;
}
let bootPromise;
async function boot() { if (!bootPromise) bootPromise = ensureSchema().catch(error => { bootPromise = null; throw error; }); await bootPromise; }
async function getVoteTotal(classCode) { return (await read('Votos')).filter(v => v.turma === classCode).reduce((n,v)=>n+Number(v.quantidade||0),0); }
async function getLimit(classCode) { const c=(await read('Configuracoes')).find(x=>x.turma===classCode); return c ? Number(c.limite_votos||0) : 0; }
async function saveVote(classCode, candidateId) {
  const votes = await read('Votos');
  const existing = votes.find(v=>v.turma===classCode && v.candidato_id===candidateId);
  if (existing) {
    const row = votes.indexOf(existing)+2;
    await updateCell('Votos', row, 3, Number(existing.quantidade||0)+1);
  } else await append('Votos', [[classCode,candidateId,1]]);
}

export default async function handler(req,res) {
  try {
    const route = (req.url.split('?')[0].replace(/^\/api\/?/, '') || '');
    if (req.method === 'OPTIONS') return res.status(204).end();
    await boot();

    if (route === 'config' && req.method === 'GET') return json(res,200,{classes:CLASSES});

    if (route === 'register' && req.method === 'POST') {
      const {name,classCode}=body(req);
      const clean=String(name||'').trim().replace(/\s+/g,' ');
      if (clean.length<5 || clean.split(' ').length<2) return json(res,400,{error:'Informe seu nome completo.'});
      if (!CLASS_MAP.has(classCode)) return json(res,400,{error:'Turma inválida.'});
      const result=await withLock(async()=>{
        const limit=await getLimit(classCode), total=await getVoteTotal(classCode);
        if (limit>0 && total>=limit) throw new Error('A votação desta turma foi encerrada: limite de votos atingido.');
        const students=await read('Alunos');
        const exists=students.find(s=>active(s.ativo) && s.turma===classCode && String(s.nome).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase()===clean.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase());
        if (exists) throw new Error(active(exists.codigo_utilizado) ? 'Este participante já votou.' : 'Este nome já está cadastrado. Solicite seu código à organização.');
        const id=cryptoRandomId(); const code=makeCode();
        await append('Alunos',[[id,clean,classCode,true,new Date().toISOString(),sha256(normalizeCode(code)),false]]);
        return {code,name:clean,classCode,classLabel:CLASS_MAP.get(classCode)};
      });
      return json(res,200,result);
    }

    if (route === 'candidates' && req.method === 'POST') {
      const {code}=body(req); const hash=sha256(normalizeCode(code));
      const students=await read('Alunos'); const voter=students.find(s=>s.codigo_hash===hash && active(s.ativo));
      if (!voter) return json(res,400,{error:'Código inválido.'});
      if (active(voter.codigo_utilizado)) return json(res,409,{error:'Este código já foi utilizado.'});
      const limit=await getLimit(voter.turma), total=await getVoteTotal(voter.turma);
      if (limit>0 && total>=limit) return json(res,409,{error:'A votação desta turma foi encerrada: limite de votos atingido.'});
      const candidates=students.filter(s=>active(s.ativo)&&s.turma===voter.turma&&s.id!==voter.id).map(s=>({id:s.id,name:s.nome}));
      return json(res,200,{classCode:voter.turma,classLabel:CLASS_MAP.get(voter.turma),candidates});
    }

    if (route === 'vote' && req.method === 'POST') {
      const {code,candidateId}=body(req);
      const result=await withLock(async()=>{
        const hash=sha256(normalizeCode(code)); const students=await read('Alunos');
        const voter=students.find(s=>s.codigo_hash===hash && active(s.ativo));
        if (!voter) throw new Error('Código inválido.');
        if (active(voter.codigo_utilizado)) throw new Error('Este código já foi utilizado.');
        if (!candidateId) throw new Error('Selecione um candidato.');
        if (String(candidateId)===String(voter.id)) throw new Error('Você não pode votar em si mesmo.');
        const candidate=students.find(s=>String(s.id)===String(candidateId)&&s.turma===voter.turma&&active(s.ativo));
        if (!candidate) throw new Error('Candidato inválido para sua turma.');
        const limit=await getLimit(voter.turma), total=await getVoteTotal(voter.turma);
        if (limit>0 && total>=limit) throw new Error('A votação desta turma atingiu o limite configurado.');
        await saveVote(voter.turma,candidate.id);
        const row=students.indexOf(voter)+2;
        await updateCell('Alunos',row,7,true);
        return {success:true};
      });
      return json(res,200,result);
    }

    if (route === 'admin/login' && req.method === 'POST') {
      const {password}=body(req);
      const expected=required('ADMIN_PASSWORD');
      const a=Buffer.from(String(password||'')), b=Buffer.from(expected);
      if (a.length!==b.length || ! (await import('node:crypto')).default.timingSafeEqual(a,b)) return json(res,401,{error:'Senha incorreta.'});
      return json(res,200,{token:signSession({admin:true})});
    }

    if (route.startsWith('admin/')) {
      requireAdmin(req);
      if (route==='admin/data' && req.method==='GET') {
        const [students,votes,configs]=await Promise.all([read('Alunos'),read('Votos'),read('Configuracoes')]);
        const activeStudents=students.filter(s=>active(s.ativo));
        const participation=activeStudents.map(s=>({id:s.id,name:s.nome,classCode:s.turma,classLabel:CLASS_MAP.get(s.turma),voted:active(s.codigo_utilizado)}));
        const results=CLASSES.map(([code,label])=>({code,label,total:votes.filter(v=>v.turma===code).reduce((n,v)=>n+Number(v.quantidade||0),0),limit:Number(configs.find(c=>c.turma===code)?.limite_votos||0),active:configs.find(c=>c.turma===code)?.ativa!==false,entries:votes.filter(v=>v.turma===code).map(v=>({name:activeStudents.find(s=>s.id===v.candidato_id)?.nome||'Participante removido',count:Number(v.quantidade||0)})).sort((a,b)=>b.count-a.count)}));
        return json(res,200,{students:participation,results,summary:{participants:participation.length,voted:participation.filter(s=>s.voted).length,pending:participation.filter(s=>!s.voted).length}});
      }
      if (route==='admin/limits' && req.method==='POST') {
        const {limits}=body(req);
        await withLock(async()=>{
          const configs=await read('Configuracoes');
          for (const [code] of CLASSES) {
            if (!(code in (limits||{}))) continue;
            const value=Number(limits[code]);
            if (!Number.isInteger(value)||value<0) throw new Error(`Limite inválido para ${code}. Use 0 para ilimitado.`);
            const idx=configs.findIndex(c=>c.turma===code);
            if (idx<0) await append('Configuracoes',[[code,value,true]]); else await updateCell('Configuracoes',idx+2,2,value);
          }
        });
        return json(res,200,{success:true});
      }
      if (route==='admin/import' && req.method==='POST') {
        const {classCode,names}=body(req); if(!CLASS_MAP.has(classCode)) return json(res,400,{error:'Turma inválida.'});
        const created=await withLock(async()=>{
          const all=await read('Alunos'); const seen=new Set(all.filter(s=>s.turma===classCode).map(s=>normName(s.nome))); const out=[];
          for(const line of String(names||'').split(/\r?\n/)){const name=line.trim().replace(/\s+/g,' '); if(!name)continue; if(name.split(' ').length<2)continue; const key=normName(name); if(seen.has(key))continue; seen.add(key); const code=makeCode(); out.push([cryptoRandomId(),name,classCode,true,new Date().toISOString(),sha256(normalizeCode(code)),false,code]);}
          if(out.length) await append('Alunos',out.map(r=>r.slice(0,7)));
          return out.map(r=>({name:r[1],code:r[7]}));
        });
        return json(res,200,{created,imported:created.length});
      }
      if (route==='admin/add' && req.method==='POST') {
        const {name,classCode}=body(req); if(!CLASS_MAP.has(classCode)||String(name||'').trim().split(/\s+/).length<2) return json(res,400,{error:'Informe nome completo e turma.'});
        const code=makeCode(); await withLock(async()=>{const students=await read('Alunos'); if(students.some(s=>s.turma===classCode&&normName(s.nome)===normName(name)))throw new Error('Participante já cadastrado.'); await append('Alunos',[[cryptoRandomId(),String(name).trim(),classCode,true,new Date().toISOString(),sha256(normalizeCode(code)),false]]);});
        return json(res,200,{code});
      }
      if (route==='admin/remove' && req.method==='POST') {
        const {id}=body(req); await withLock(async()=>{const s=await read('Alunos');const i=s.findIndex(x=>x.id===id);if(i<0)throw new Error('Participante não encontrado.');await updateCell('Alunos',i+2,4,false);}); return json(res,200,{success:true});
      }
      if (route==='admin/reset-votes' && req.method==='POST') {
        await withLock(async()=>{const students=await read('Alunos');const votes=await read('Votos');for(let i=0;i<students.length;i++)await updateCell('Alunos',i+2,7,false);if(votes.length){const api=(await import('googleapis')).google; const auth=new api.auth.GoogleAuth({credentials:JSON.parse(required('GOOGLE_SERVICE_ACCOUNT_JSON')),scopes:['https://www.googleapis.com/auth/spreadsheets']});const cli=await auth.getClient();const g=api.sheets({version:'v4',auth:cli});await g.spreadsheets.values.clear({spreadsheetId:required('GOOGLE_SHEET_ID'),range:'Votos!A2:C'});}});return json(res,200,{success:true});
      }
    }
    return json(res,404,{error:'Rota não encontrada.'});
  } catch (error) { return json(res,400,{error:error.message||'Erro inesperado.'}); }
}
function cryptoRandomId(){return randomUUID();}
function normName(v){return String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim().replace(/\s+/g,' ');}
