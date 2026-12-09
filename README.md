# Residência Full Stack 5.0 — Votação Web

Portabilidade do projeto Google Apps Script para uma aplicação web na Vercel. Os alunos não precisam de conta Google nem e-mail. O Google Sheets é acessado somente pelo backend usando uma Service Account.

## O que está incluído

- Banner e identidade visual existentes (`banner.webp` na raiz de publicação).
- Cadastro de aluno novo por nome e turma, com código individual criptograficamente seguro.
- Acesso de aluno já cadastrado usando o código que recebeu anteriormente.
- Escolha de colega ativo da própria turma e confirmação digitando novamente o código.
- Área da organização com importação em lote, cadastro individual, exportação única dos códigos, lista de participação, resultados agregados, limites e ativação/desativação de participantes.
- Reset de votos separado do reset completo dos cadastros.
- Trava distribuída do Upstash Redis e gravação em lote da participação e apuração.

## Estrutura

```text
api/[[...route]].js   API Vercel
lib/config.js         turmas
lib/security.js       códigos e sessões assinadas
lib/sheets.js         acesso ao Sheets e migração controlada
banner.webp           banner
index.html, app.js, styles.css
scripts/migrate.js    migração manual, fora das requisições
test/                 testes automatizados com mocks
```

## Planilha e migração

Faça uma cópia de segurança antes de conectar uma planilha. A estrutura é:

- `Alunos`: `id`, `nome`, `turma`, `ativo`, `criado_em`, `codigo_hash`, `codigo_utilizado`.
- `Codigos`: origem histórica da migração; não armazena novos códigos.
- `Votos`: somente `turma`, `candidato_id`, `quantidade` agregada.
- `Configuracoes`: `turma`, `limite_votos`, `ativa`.

O backend não cria abas, muda cabeçalhos nem migra dados durante requisições. Para testar, aponte `.env.local` para a **cópia** da planilha e a chave da Service Account autorizada nela. Preencha as variáveis na seção abaixo e execute:

```powershell
$env:CONFIRM_SHEETS_MIGRATION = '1'
npm run migrate:schema
Remove-Item Env:CONFIRM_SHEETS_MIGRATION
```

O script verifica os cabeçalhos antes de alterá-los, completa as colunas compatíveis de `Alunos`, migra hashes de `Codigos` sem apagar a origem e inclui configurações ausentes. É idempotente. Confira a planilha de cópia depois da migração antes de configurar qualquer ambiente com os dados reais.

## Variáveis de ambiente

Configure estes nomes na Vercel em **Project → Settings → Environment Variables**. O JSON da Service Account deve ser válido, com `private_key` escapada como `\n` dentro do JSON.

| Variável | Conteúdo |
|---|---|
| `GOOGLE_SHEET_ID` | ID da planilha (entre `/d/` e `/edit` na URL) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | JSON completo da Service Account |
| `ADMIN_PASSWORD` | Senha forte da organização |
| `SESSION_SECRET` | Segredo aleatório com pelo menos 32 caracteres |
| `UPSTASH_REDIS_REST_URL` | REST URL do Upstash |
| `UPSTASH_REDIS_REST_TOKEN` | REST Token do Upstash |

Nunca envie valores de credenciais pelo chat nem os inclua no código. `.env.local`, `.env` e arquivos de credencial são ignorados pelo Git.

## Vercel e publicação

O preset apropriado é **Other**, pois a interface é HTML/CSS/JavaScript sem etapa de compilação. A raiz do projeto deve ser a raiz do repositório; deixe o Build Command vazio e o Install Command automático.

O `vercel.json` fixa `framework: null` e `outputDirectory: "."`. No preset Other, a Vercel escolhe `public` como saída padrão quando essa pasta existe. Ela foi removida como diretório de publicação; o banner está na raiz junto a `index.html`, `app.js` e `styles.css`. Assim `/banner.webp` e os outros arquivos são servidos pela mesma saída. `/api/...` continua associado à função catch-all, sem rewrite adicional.

Depois de revisar o Preview, publique por merge na `main` ou pelo fluxo usual do projeto. A alteração não realiza deploy por si mesma. Verifique `/`, `/app.js`, `/styles.css` e `/banner.webp` (HTTP 200) e `/api/health` (`{"status":"ok"}`).

## Desenvolvimento e testes

```bash
npm install
npm run dev
npm test
```

O servidor local usa `scripts/dev-server.js` e executa as mesmas rotas da API sem exigir login no Vercel CLI nem Upstash. Abra o endereço exibido no terminal (por padrão `http://localhost:3000`); não use Live Server na porta 5501. Se `GOOGLE_SHEET_ID` e um `GOOGLE_SERVICE_ACCOUNT_JSON` válido estiverem em `.env.local` ou `.env`, o servidor usa o Google Sheets real. Sem essas duas variáveis, usa uma demonstração isolada em memória cujos dados somem ao encerrar. A senha da área Organização usa `ADMIN_PASSWORD` do arquivo de ambiente; se não existir, o terminal informa uma senha temporária. Em produção, a Vercel usa Google Sheets e Upstash pelas variáveis de ambiente configuradas no projeto. Os testes automatizados usam mocks locais e não alteram uma planilha.

## Segurança e sigilo

- O navegador nunca recebe a chave da Service Account.
- O banco guarda hashes, nunca códigos em texto puro.
- O código é validado novamente no backend na confirmação. Um desafio assinado e curto vincula o código confirmado ao aluno que carregou a lista de candidatos.
- O voto é contado em uma chamada de atualização em lote junto com a marca de participação; a planilha não armazena o ID do eleitor na linha agregada de votos.
- A interface administrativa informa quem participou e mostra contagens agregadas por candidato. Não mantém a associação entre eleitor e candidato. Horários ou outros metadados externos ainda podem permitir correlação; não se declara anonimato absoluto.
- O lock Redis expira em 90 segundos e a função tem duração máxima de 30 segundos. O desbloqueio compara o token do lock antes de liberá-lo.
- Rotas públicas e login têm rate limit; o código tem 50 bits de entropia e é gerado por `crypto.randomInt`.
- A combinação Sheets + Redis deve ser ensaiada com cópia e carga simultânea. Esses serviços externos não foram testados pelos testes automatizados.

## Ensaio recomendado

1. Cadastre duas pessoas de teste na mesma turma pela cópia da planilha.
2. Teste o código recém-criado e um código migrado da aba `Codigos`.
3. Confirme que cada código só vota uma vez e que o painel não mostra escolha individual.
4. Configure o limite 1 e confirme que um segundo voto é bloqueado.
5. Envie duas requisições simultâneas e confira o total agregado.
6. Teste importação/exportação, filtros, ativação de aluno, reset de votos e reset completo na cópia.
