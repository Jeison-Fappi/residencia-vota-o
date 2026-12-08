# Residência Full Stack 5.0 — Votação Web

Portabilidade do projeto Google Apps Script para uma aplicação web na Vercel. A interface não exige conta Google nem e-mail dos participantes. O Google Sheets é acessado exclusivamente pelo backend usando uma Service Account.

## O que está incluído

- Banner original recuperado do HTML anterior (`public/banner.webp`).
- Cadastro por nome e turma, geração de código individual, escolha de colega da própria turma e confirmação digitando novamente o código.
- Bloqueio de voto duplicado e de voto em si mesmo.
- Área administrativa protegida por senha e sessão assinada.
- Importação em lote com exibição única dos códigos gerados.
- Lista de participantes com status **Votou / Pendente**, filtros por turma e situação.
- Apuração agregada por turma e candidato.
- Limite de votos configurável por turma (0 = ilimitado).
- Bloqueio de gravações concorrentes por lock distribuído no Upstash Redis.
- Migração dos hashes de códigos da antiga aba `Codigos` para as novas colunas da aba `Alunos`.

## Estrutura do projeto

```text
residencia-votacao/
├── api/[[...route]].js   # API serverless
├── lib/
│   ├── config.js
│   ├── security.js
│   └── sheets.js
├── public/banner.webp   # banner original
├── index.html
├── app.js
├── styles.css
├── package.json
├── vercel.json
└── .env.example
```

## 1. Preparar a planilha

1. Crie uma cópia de segurança da planilha atual antes de conectar a aplicação.
2. A planilha precisa ter as abas antigas `Alunos`, `Codigos` e `Votos` ou estar vazia.
3. Compartilhe a planilha com o e-mail da Service Account como **Editor**. Os alunos não recebem acesso à planilha.
4. Na primeira chamada à API, o backend cria `Configuracoes`, completa os cabeçalhos novos e migra os hashes antigos de `Codigos` para as colunas F/G de `Alunos`.

A estrutura usada passa a ser:

- `Alunos`: `id`, `nome`, `turma`, `ativo`, `criado_em`, `codigo_hash`, `codigo_utilizado`.
- `Votos`: `turma`, `candidato_id`, `quantidade`.
- `Configuracoes`: `turma`, `limite_votos`, `ativa`.
- `Codigos`: mantida como origem histórica da migração; não é usada para novos cadastros.

## 2. Criar credencial Google

1. No Google Cloud, crie/seleciona um projeto e habilite **Google Sheets API**.
2. Crie uma Service Account e gere uma chave JSON.
3. Copie o `client_email` da chave e compartilhe a planilha com esse e-mail como Editor.
4. Não envie a chave para o GitHub e não a coloque em `index.html`, `app.js` ou qualquer arquivo público.

## 3. Configurar Upstash Redis

Crie um banco Redis gratuito no Upstash e obtenha a REST URL e o REST Token. Ele é usado somente como trava distribuída para serializar gravações simultâneas; os dados oficiais continuam no Google Sheets.

## 4. Publicar na Vercel

1. Envie esta pasta para um repositório GitHub privado.
2. Importe o repositório na Vercel.
3. Configure as variáveis de ambiente abaixo em **Project → Settings → Environment Variables**:

| Variável | Conteúdo |
|---|---|
| `GOOGLE_SHEET_ID` | ID da planilha (entre `/d/` e `/edit` na URL) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | JSON completo da chave da Service Account, em uma linha |
| `ADMIN_PASSWORD` | Senha forte da organização |
| `SESSION_SECRET` | Segredo aleatório com pelo menos 32 caracteres |
| `UPSTASH_REDIS_REST_URL` | REST URL do Upstash |
| `UPSTASH_REDIS_REST_TOKEN` | REST Token do Upstash |

4. Faça o Deploy. A Vercel publica o frontend e as funções `/api` no mesmo domínio.

## 5. Rodar localmente

```bash
npm install
cp .env.example .env
# Preencha as variáveis no .env
npm run dev
```

## Segurança e observações importantes

- Não há login Google, coleta de e-mail ou conta para alunos.
- A senha administrativa só é verificada no backend. O token de sessão tem validade de 8 horas.
- O navegador nunca recebe a chave da Service Account.
- O voto fica agregado por turma/candidato; o status de participação fica separado na linha do aluno. Não é armazenada uma coluna que associe o aluno votante ao candidato escolhido.
- A planilha é um armazenamento simples, não um banco transacional. O lock Redis serializa operações de gravação, mas a combinação Sheets + Redis deve ser testada com uma cópia da planilha e carga simultânea antes da votação real.
- A API cria as abas/cabeçalhos necessários na primeira chamada. Faça backup antes de conectar uma planilha com dados reais.
- A antiga planilha pode conter hashes de códigos; a migração preserva o uso desses códigos. Códigos em texto puro não podem ser recuperados a partir de hashes.
- O limite é um teto para votos registrados por turma. `0` significa ilimitado. A configuração não aumenta o número de participantes cadastrados.

## Teste recomendado antes da abertura

1. Cadastre dois participantes de teste na mesma turma.
2. Confirme que cada código é exibido apenas no cadastro e que o código pode ser usado uma única vez.
3. Faça uma votação e confira que o painel mostra o participante como **Votou**, sem exibir sua escolha individual.
4. Defina limite 1 para a turma e tente registrar um segundo voto: a API deve bloquear.
5. Teste dois envios simultâneos e valide o comportamento do lock.
6. Confira resultados, filtros, importação em lote e reset em uma planilha de teste.
