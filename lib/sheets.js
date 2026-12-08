import { google } from 'googleapis';
import { required } from './security.js';

let clientPromise;
async function sheets() {
  if (!clientPromise) {
    const credentials = JSON.parse(required('GOOGLE_SERVICE_ACCOUNT_JSON'));
    const auth = new google.auth.GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
    clientPromise = auth.getClient().then(authClient => google.sheets({ version: 'v4', auth: authClient }));
  }
  return clientPromise;
}
const spreadsheetId = () => required('GOOGLE_SHEET_ID');

export async function ensureSchema() {
  const api = await sheets();
  const meta = await api.spreadsheets.get({ spreadsheetId: spreadsheetId() });
  const existing = new Set(meta.data.sheets.map(s => s.properties.title));
  const defs = {
    Alunos: ['id','nome','turma','ativo','criado_em','codigo_hash','codigo_utilizado'],
    Codigos: ['codigo_hash','aluno_id','turma','ativo','utilizado'],
    Votos: ['turma','candidato_id','quantidade'],
    Configuracoes: ['turma','limite_votos','ativa']
  };
  const requests = [];
  for (const [title, headers] of Object.entries(defs)) {
    if (!existing.has(title)) requests.push({ addSheet: { properties: { title } } });
  }
  if (requests.length) await api.spreadsheets.batchUpdate({ spreadsheetId: spreadsheetId(), requestBody: { requests } });
  for (const [title, headers] of Object.entries(defs)) {
    const got = await api.spreadsheets.values.get({ spreadsheetId: spreadsheetId(), range: `${title}!A1:Z1` }).catch(() => ({data:{values:[]}}));
    const current = got.data.values?.[0] || [];
    if (!current.length) await api.spreadsheets.values.update({ spreadsheetId: spreadsheetId(), range: `${title}!A1`, valueInputOption: 'RAW', requestBody: { values: [headers] } });
    else if (title === 'Alunos' && current.length < headers.length) {
      const legacy = headers.slice(0, current.length);
      if (legacy.some((header, index) => current[index] !== header)) {
        throw new Error('A estrutura da aba Alunos não corresponde ao formato esperado. Nenhum cabeçalho foi alterado; revise a planilha antes de continuar.');
      }
      await api.spreadsheets.values.update({ spreadsheetId: spreadsheetId(), range: `${title}!${String.fromCharCode(65 + current.length)}1`, valueInputOption: 'RAW', requestBody: { values: [headers.slice(current.length)] } });
    }
  }
  // Migração compatível com a estrutura antiga: copia hashes de Codigos para Alunos.
  const oldCodes = await read('Codigos');
  const students = await read('Alunos');
  const codeByStudent = new Map(oldCodes.map(c => [String(c.aluno_id), c]));
  const migration = [];
  students.forEach((student, index) => {
    const old = codeByStudent.get(String(student.id));
    if (old && !student.codigo_hash) migration.push({ range: `Alunos!F${index+2}:G${index+2}`, values: [[old.codigo_hash, old.utilizado === true || String(old.utilizado).toLowerCase() === 'true']] });
  });
  if (migration.length) await api.spreadsheets.values.batchUpdate({ spreadsheetId: spreadsheetId(), requestBody: { valueInputOption: 'RAW', data: migration } });
  const cfg = await read('Configuracoes');
  if (!cfg.length) await append('Configuracoes', [['SQE1',0,true],['SQE2',0,true],['TQE1',0,true],['TQE2',0,true],['SQC1',0,true],['SQC2',0,true],['TQC1',0,true],['TQC2',0,true]]);
}
export async function read(tab) {
  const api = await sheets();
  const r = await api.spreadsheets.values.get({ spreadsheetId: spreadsheetId(), range: `${tab}!A:Z` });
  const rows = r.data.values || [];
  if (!rows.length) return [];
  const headers = rows[0];
  return rows.slice(1).filter(row => row.some(v => v !== '')).map(row => Object.fromEntries(headers.map((h,i) => [h,row[i] ?? ''])));
}
export async function append(tab, rows) {
  const api = await sheets();
  await api.spreadsheets.values.append({ spreadsheetId: spreadsheetId(), range: `${tab}!A:Z`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values: rows } });
}
export async function updateCell(tab, row, col, value) {
  const api = await sheets();
  const column = String.fromCharCode(64 + col);
  await api.spreadsheets.values.update({ spreadsheetId: spreadsheetId(), range: `${tab}!${column}${row}`, valueInputOption: 'RAW', requestBody: { values: [[value]] } });
}
export async function batchUpdateCells(requests) {
  const api = await sheets();
  await api.spreadsheets.values.batchUpdate({ spreadsheetId: spreadsheetId(), requestBody: { valueInputOption: 'RAW', data: requests } });
}
