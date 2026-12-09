const $ = id => document.getElementById(id);
// Mantém o seletor utilizável mesmo quando a API está indisponível. A API
// continua validando a turma antes de gravar qualquer cadastro ou voto.
const DEFAULT_CLASSES = [
  ['SQE1', 'Segunda e quinta • Esteio • Manhã'],
  ['SQE2', 'Segunda e quinta • Esteio • Tarde'],
  ['TQE1', 'Terça e quinta • Esteio • Manhã'],
  ['TQE2', 'Terça e quinta • Esteio • Tarde'],
  ['SQC1', 'Segunda e quinta • Canoas • Manhã'],
  ['SQC2', 'Segunda e quinta • Canoas • Tarde'],
  ['TQC1', 'Terça e quinta • Canoas • Manhã'],
  ['TQC2', 'Terça e quinta • Canoas • Tarde']
];
let classes = DEFAULT_CLASSES, generatedCode = '', selectedCandidate = '', voteChallenge = '', adminToken = '', adminData = null, codeCopied = false;

const api = async (path, data, method = 'POST', admin = false) => {
  const response = await fetch(`/api/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(admin ? { Authorization: `Bearer ${adminToken}` } : {}) },
    ...(method === 'GET' ? {} : { body: JSON.stringify(data || {}) })
  });
  const raw = await response.text();
  let result;
  try { result = JSON.parse(raw); }
  catch {
    const message = response.status === 404
      ? `A rota /api/${path} não foi encontrada. Abra a versão da Vercel com a função de API ativa; abrir o HTML ou usar Live Server não inicia o backend.`
      : `A rota /api/${path} respondeu HTTP ${response.status} sem JSON. Verifique se o backend da Vercel está ativo.`;
    throw new Error(message);
  }
  if (!response.ok) throw new Error(result.error || 'Não foi possível concluir a operação.');
  return result;
};

function toast(message) {
  $('toast').textContent = message;
  $('toast').classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => $('toast').classList.add('hidden'), 4200);
}
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
function showStep(id, step, title, description) {
  ['student-register-form', 'code-panel', 'candidate-box', 'confirmation-panel'].forEach(item => $(item).classList.toggle('hidden', item !== id));
  $('existing-code-entry').classList.toggle('hidden', id !== 'student-register-form');
  $('existing-code-form').classList.toggle('hidden', id !== 'student-register-form');
  $('voting-step').textContent = step;
  $('voting-title').textContent = title;
  $('voting-description').textContent = description;
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
function fillClasses() {
  const options = classes.map(([code, label]) => `<option value="${esc(code)}">${esc(code)} — ${esc(label)}</option>`).join('');
  $('student-class').innerHTML = '<option value="">Selecione sua turma</option>' + options;
  $('admin-add-class').innerHTML = '<option value="">Selecione uma turma</option>' + options;
  $('import-class').innerHTML = '<option value="">Selecione uma turma</option>' + options;
  $('student-filter').innerHTML = '<option value="">Todas as turmas</option>' + options;
}
async function init() {
  // Preenche a tela primeiro: um erro temporário no endpoint /api/config não
  // deve deixar o formulário sem opções de turma.
  fillClasses();
  $('import-preview').textContent = 'Nenhum nome informado.';
  try {
    const cfg = await api('config', null, 'GET');
    if (Array.isArray(cfg.classes) && cfg.classes.length) classes = cfg.classes;
    fillClasses();
  } catch (error) {
    console.error('Não foi possível atualizar as turmas pela API:', error);
    // As turmas conhecidas ficam disponíveis pela lista local; operações que
    // gravam dados ainda exibem a falha real caso o backend não esteja pronto.
  }
}

$('student-register-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('register-student');
  button.disabled = true;
  button.textContent = 'Preparando seu acesso...';
  try {
    const result = await api('register', { name: $('student-name').value, classCode: $('student-class').value });
    generatedCode = result.code;
    // Novo código gerado: o aluno ainda precisa copiá-lo para continuar.
    codeCopied = false;
    $('copy-warning')?.classList.remove('hidden');
    $('generated-code').textContent = generatedCode;
    showStep('code-panel', '02', 'Seu código foi gerado', 'Guarde o código para confirmar seu voto.');
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; button.textContent = 'Continuar →'; }
});

// Libera o avanço quando o aluno copia OU baixa o código.
function markCodeSaved() {
  codeCopied = true;
  $('copy-warning')?.classList.add('hidden');
}

$('copy-code').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(generatedCode);
    toast('Código copiado!');
  } catch {
    // Alguns navegadores/celulares bloqueiam a cópia automática; o código
    // aparece no aviso para que a pessoa possa anotá-lo.
    toast(`Não foi possível copiar automaticamente. Anote seu código: ${generatedCode}`);
  }
  markCodeSaved();
});

$('download-code')?.addEventListener('click', () => {
  const name = $('student-name').value.trim();
  const text = `Código de confirmação da votação\r\n${name ? `Nome: ${name}\r\n` : ''}Código: ${generatedCode}\r\n\r\nGuarde este arquivo. Você vai precisar do código para confirmar seu voto.\r\n`;
  const url = URL.createObjectURL(new Blob(['\uFEFF' + text], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'meu-codigo-de-votacao.txt';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('Código baixado!');
  markCodeSaved();
});

async function loadCandidates() {
  const result = await api('candidates', { code: generatedCode });
  voteChallenge = result.challenge;
  $('class-pill').textContent = `${result.classCode} — ${result.classLabel}`;
  $('candidate-list').replaceChildren();
  selectedCandidate = '';
  if (!result.candidates.length) {
    $('candidate-list').textContent = 'Não há outros participantes cadastrados nesta turma.';
    $('continue-to-confirmation').disabled = true;
    showStep('candidate-box', '03', 'Escolha quem fez a diferença', 'Selecione um colega da sua turma.');
    return;
  }
  result.candidates.forEach(candidate => {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    const name = document.createElement('span');
    label.className = 'candidate';
    radio.type = 'radio';
    radio.name = 'candidate';
    radio.value = candidate.id;
    name.textContent = candidate.name;
    radio.addEventListener('change', () => { selectedCandidate = candidate.id; $('continue-to-confirmation').disabled = false; });
    label.append(radio, name);
    $('candidate-list').append(label);
  });
  $('continue-to-confirmation').disabled = true;
  showStep('candidate-box', '03', 'Escolha quem fez a diferença', 'Selecione um colega da sua turma.');
}
$('continue-to-candidates').addEventListener('click', async () => {
  if (!codeCopied) {
    toast('Por favor, copie ou baixe o código antes de continuar.');
    return;
  }
  try { await loadCandidates(); } catch (error) { toast(error.message); }
});
$('existing-code-form').addEventListener('submit', async event => {
  event.preventDefault();
  generatedCode = $('existing-code').value.trim();
  try { await loadCandidates(); } catch (error) { toast(error.message); }
});
$('continue-to-confirmation').addEventListener('click', () => {
  if (!selectedCandidate) return;
  const candidate = $('candidate-list').querySelector('input:checked');
  $('selected-candidate-name').textContent = candidate?.nextElementSibling?.textContent || '';
  $('confirmation-code').value = '';
  showStep('confirmation-panel', '04', 'Confirme sua escolha', 'Confira o nome e digite o código que recebeu no início.');
});
$('back-to-candidates').addEventListener('click', () => showStep('candidate-box', '03', 'Escolha quem fez a diferença', 'Selecione um colega da sua turma.'));
$('confirmation-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('submit-vote');
  button.disabled = true;
  button.textContent = 'Registrando voto...';
  try {
    await api('vote', { code: $('confirmation-code').value, candidateId: selectedCandidate, challenge: voteChallenge });
    $('student-panel').classList.add('hidden');
    $('success-panel').classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    generatedCode = '';
    selectedCandidate = '';
    voteChallenge = '';
    codeCopied = false;
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; button.textContent = 'Confirmar e registrar meu voto ✓'; }
});

$('home-logo').addEventListener('click', () => {
  $('student-panel').classList.remove('hidden');
  $('success-panel').classList.add('hidden');
  $('admin-panel').classList.add('hidden');
  $('admin-login').classList.remove('hidden');
  $('admin-content').classList.add('hidden');
  $('student-name').value = '';
  $('student-class').value = '';
  $('existing-code').value = '';
  $('admin-password').value = '';
  adminToken = '';
  adminData = null;
  generatedCode = '';
  selectedCandidate = '';
  voteChallenge = '';
  codeCopied = false;
  showStep('student-register-form', '01', 'Identifique-se para votar', 'Informe seu nome completo e sua turma para iniciar.');
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

$('admin-open').addEventListener('click', () => {
  $('admin-panel').classList.toggle('hidden');
  $('admin-panel').scrollIntoView({ behavior: 'smooth' });
});
$('admin-login-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const result = await api('admin/login', { password: $('admin-password').value });
    adminToken = result.token;
    $('admin-login').classList.add('hidden');
    $('admin-content').classList.remove('hidden');
    await refreshAdmin();
  } catch (error) { toast(error.message); }
});
document.querySelectorAll('.admin-tab').forEach(button => button.addEventListener('click', () => {
  document.querySelectorAll('.admin-tab').forEach(tab => tab.classList.toggle('active', tab === button));
  document.querySelectorAll('.admin-view').forEach(view => view.classList.toggle('hidden', view.id !== button.dataset.view));
}));

function downloadCodeList(entries) {
  const field = value => {
    const text = String(value ?? '');
    const safe = /^[\s]*[=+\-@]/.test(text) ? `'${text}` : text;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const csv = '\uFEFFnome,codigo\r\n' + entries.map(item => `${field(item.name)},${field(item.code)}`).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'codigos-participantes.csv';
  link.click();
  URL.revokeObjectURL(url);
}
function showCodes(container, entries) {
  container.replaceChildren();
  container.classList.remove('hidden');
  const heading = document.createElement('h3');
  const note = document.createElement('p');
  const textarea = document.createElement('textarea');
  const copy = document.createElement('button');
  const exportButton = document.createElement('button');
  const text = entries.map(item => `${item.name};${item.code}`).join('\n');
  heading.textContent = 'Códigos gerados — guarde a lista agora';
  note.className = 'muted';
  note.textContent = 'Os códigos não serão exibidos novamente.';
  textarea.rows = Math.min(12, Math.max(3, entries.length));
  textarea.readOnly = true;
  textarea.value = text;
  copy.type = exportButton.type = 'button';
  copy.className = exportButton.className = 'btn btn-outline';
  copy.textContent = 'Copiar lista';
  exportButton.textContent = 'Exportar CSV';
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(text); toast('Lista copiada.'); }
    catch { textarea.select(); toast('Selecione e copie a lista.'); }
  });
  exportButton.addEventListener('click', () => downloadCodeList(entries));
  container.append(heading, note, textarea, copy, exportButton);
}

async function refreshAdmin() {
  try { adminData = await api('admin/data', null, 'GET', true); renderAdmin(); }
  catch (error) { toast(error.message); }
}
function renderAdmin() {
  const summary = adminData.summary;
  $('admin-summary').innerHTML = [['Participantes', summary.participants], ['Já votaram', summary.voted], ['Faltam votar', summary.pending]].map(([label, value]) => `<div class="stat"><small>${label}</small><strong>${value}</strong></div>`).join('');
  const classCode = $('student-filter').value;
  const status = $('status-filter').value;
  const list = adminData.students.filter(student => (!classCode || student.classCode === classCode) && (status === 'all' || (status === 'voted' ? student.voted : !student.voted)));
  $('student-list').innerHTML = list.map(student => `<div class="student-row"><span>${esc(student.name)}<small>${esc(student.classCode)} — ${esc(student.classLabel)}</small></span><span class="status ${student.active ? (student.voted ? 'yes' : 'no') : 'inactive'}">${student.active ? (student.voted ? 'Votou' : 'Pendente') : 'Inativo'}</span><button class="remove" data-id="${esc(student.id)}" data-active="${student.active}">${student.active ? 'Desativar' : 'Ativar'}</button></div>`).join('') || '<p class="muted">Nenhum participante encontrado.</p>';
  $('student-list').querySelectorAll('.remove').forEach(button => button.addEventListener('click', async () => {
    const isActive = button.dataset.active !== 'true';
    if (!confirm(`${isActive ? 'Ativar' : 'Desativar'} este participante?`)) return;
    try { await api('admin/set-active', { id: button.dataset.id, isActive }, 'POST', true); await refreshAdmin(); }
    catch (error) { toast(error.message); }
  }));
  $('results-list').innerHTML = adminData.results.map(result => `<div class="result-group"><h4>${esc(result.code)} — ${esc(result.label)} <span style="float:right;color:#71808a">${result.total} voto(s)${result.limit ? ` / ${result.limit}` : ''}${result.active ? '' : ' • encerrada'}</span></h4>${result.entries.length ? result.entries.map(item => `<div class="result-row"><span>${esc(item.name)}</span><b>${item.count}</b></div>`).join('') : '<p class="muted">Sem votos registrados.</p>'}</div>`).join('');
  $('limits-list').innerHTML = adminData.results.map(result => `<label class="limit-row"><span><b>${esc(result.code)}</b><small>${esc(result.label)}</small></span><input type="number" min="0" step="1" name="${esc(result.code)}" value="${result.limit}" aria-label="Limite de votos ${esc(result.code)}"></label>`).join('');
}
$('student-filter').addEventListener('change', () => adminData && renderAdmin());
$('status-filter').addEventListener('change', () => adminData && renderAdmin());
$('refresh-admin').addEventListener('click', refreshAdmin);

$('admin-add-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const result = await api('admin/add', { name: $('admin-add-name').value, classCode: $('admin-add-class').value }, 'POST', true);
    showCodes($('admin-add-output'), [{ name: result.name, code: result.code }]);
    $('admin-add-form').reset();
    await refreshAdmin();
  } catch (error) { toast(error.message); }
});
$('import-names').addEventListener('input', () => {
  const names = $('import-names').value.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
  $('import-preview').textContent = `${names.length} nome(s) informado(s).`;
});
$('import-students-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const result = await api('admin/import', { classCode: $('import-class').value, names: $('import-names').value }, 'POST', true);
    showCodes($('import-output'), result.created);
    $('import-names').value = '';
    $('import-preview').textContent = `${result.imported} participante(s) importado(s).`;
    await refreshAdmin();
    toast(`${result.imported} participante(s) importado(s).`);
  } catch (error) { toast(error.message); }
});
$('limits-form').addEventListener('submit', async event => {
  event.preventDefault();
  const limits = {};
  $('limits-list').querySelectorAll('input').forEach(input => { limits[input.name] = Number(input.value); });
  try { await api('admin/limits', { limits }, 'POST', true); await refreshAdmin(); toast('Limites salvos com sucesso.'); }
  catch (error) { toast(error.message); }
});
$('reset-votes').addEventListener('click', async () => {
  if (!confirm('Zerar a apuração e liberar novamente todos os códigos?')) return;
  try { await api('admin/reset-votes', { confirmation: 'ZERAR VOTOS' }, 'POST', true); await refreshAdmin(); toast('Votação zerada.'); }
  catch (error) { toast(error.message); }
});
$('reset-all').addEventListener('click', async () => {
  if (!confirm('Isso apagará os cadastros, códigos e votos. Os limites por turma serão mantidos. Continuar?')) return;
  if (prompt('Digite APAGAR TODOS OS CADASTROS para confirmar:') !== 'APAGAR TODOS OS CADASTROS') return;
  try { await api('admin/reset-all', { confirmation: 'APAGAR TODOS OS CADASTROS' }, 'POST', true); await refreshAdmin(); toast('Cadastros e votação removidos.'); }
  catch (error) { toast(error.message); }
});

init();
