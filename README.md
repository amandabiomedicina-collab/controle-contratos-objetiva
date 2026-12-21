# Objetiva Atacadista — Controle e Alerta de Contratos

Sistema web protegido por login para gestão da carteira contratual da **Objetiva Atacadista da Construção**, com identidade visual oficial, cadastro/edição/exclusão (CRUD), anexo de PDFs dos contratos, nova regra de alerta considerando prazo de denúncia, auditoria com nome do responsável e exportação nativa para **Excel (`.xlsx`)** e **CSV**.

---

## Como usar no computador (Modo Local)

1. Dê um clique duplo em **`iniciar-local.bat`** (ou execute `python server.py` no terminal).
2. O painel abrirá em `http://localhost:8088`.
3. **Primeiro acesso:** crie sua conta Administradora com seu **Nome**, **CPF** e **e-mail `@objetivaatacadista.com.br`**. A partir daí, todas as alterações gravam automaticamente o seu nome, data e hora.
4. **Liberação de novos usuários:** colaboradores podem clicar em **Solicitar acesso** na tela de login informando CPF e e-mail `@objetivaatacadista.com.br`. O acesso fica **Pendente** até um Administrador liberar no botão **Usuários** (que exibe um contador de pendências no topo).
5. **Recuperação de senha por e-mail (`@objetivaatacadista.com.br`):** na Hostinger, funciona via `mail()` ou configurando as variáveis de ambiente `SMTP_HOST`, `SMTP_PORT` (`587` ou `465`), `SMTP_USER`, `SMTP_PASS` e `SMTP_FROM` no servidor. Em modo local sem SMTP, o Administrador também pode redefinir a senha em 1 clique no modal **Usuários**.

---

## Regra do Alerta de Continuidade (dias corridos)

- **Limite de Denúncia** = `Data Término − Prazo de Denúncia` (0 dias quando `-`).
- **Avaliar Continuidade (-30d)** = `Limite de Denúncia − 30 dias corridos` (`Data Término − (Prazo de Denúncia + 30 dias)`).
  - Exemplo: Término `01/07/2027` + Denúncia `30 DIAS` → Limite Denúncia em `01/06/2027` e Avaliação em `02/05/2027`.
  - Exemplo: Denúncia `60 DIAS` → Avaliação 90 dias corridos antes do término.
  - Exemplo: Denúncia `90 DIAS` → Avaliação 120 dias corridos antes do término.

---

## Anexos de PDF (Original + Aditivos) e Ficha de Resumo Contratual (v2.0)

- No modal **Novo Contrato** ou **Editar Contrato**, você pode anexar **um ou vários PDFs** (ex.: *Contrato Original*, *Termo Aditivo*, *Proposta / Anexo*, até 20 MB cada).
- Os arquivos ficam salvos em `data/uploads/` (bloqueados para acesso direto via URL por `data/.htaccess`, acessíveis apenas após login).
- Dentro de cada contrato (Grade, Fichas ou Painel de Detalhes), o botão **Resumo / Abrir Resumo** abre a **Ficha de Resumo Contratual (Versão 2.0 | Governança Administrativa)**:
  - **Gerar Resumo com IA:** envia todos os PDFs anexados do contrato + o prompt oficial (`data/prompt_resumo_v2.md`) para o motor configurado, gera as 13 seções padronizadas com rastreabilidade (cláusula/página) e salva permanentemente no banco.
  - **Editar / Colar Manualmente:** permite ajustar ou colar uma ficha gerada externamente.
  - **Imprimir / Salvar PDF:** gera o documento formatado com a logo oficial da Objetiva, pronto para impressão ou PDF.
- **Como configurar o motor de IA (Admin):**
  - **Na Hostinger (recomendado):** configure uma das variáveis de ambiente no servidor:
    - `GEMINI_API_KEY` *(padrão: `gemini-2.5-flash`, ajustável via `GEMINI_MODEL`)*
    - `ANTHROPIC_API_KEY` *(padrão: `claude-sonnet-4-20250514`, ajustável via `ANTHROPIC_MODEL`)*
    - `OPENAI_API_KEY` *(padrão: `gpt-4.1`, ajustável via `OPENAI_MODEL`)*
  - **No PC local ou pela tela do painel:** faça login como Administrador e clique no botão **Configurar IA** no topo para informar a chave e escolher o motor ativo.

---

## Como migrar para a máquina da empresa ou publicar na Hostinger

1. Dê um clique duplo em **`gerar-pacote-migracao.bat`**.
2. Ele gera um arquivo `pacote-migracao-contratos-AAAAMMDD-HHMMSS.zip` contendo:
   - Todo o sistema (`index.html`, `assets/`, `api/`),
   - O banco completo (`data/contratos.db`) já com seus contratos, usuários, senhas (hash PBKDF2-SHA256 compatível entre Python e PHP!) e histórico de alterações,
   - Todos os PDFs anexados (`data/uploads/`).
3. **Na máquina da empresa:** extraia o `.zip` e clique em `iniciar-local.bat` (requer Python 3).
4. **Na Hostinger:**
   - No **hPanel → Gerenciador de Arquivos → `public_html`**, crie a pasta `contratos` e extraia o `.zip` lá dentro (pode apagar `server.py` e os `.bat` da Hostinger após extrair).
   - **SQLite automático (padrão):** já funciona imediatamente com todos os usuários, contratos e PDFs migrados!
   - **MySQL opcional:** se o TI preferir MySQL, basta configurar as variáveis de ambiente `DB_HOST`, `DB_NAME`, `DB_USER` e `DB_PASS` no servidor da Hostinger.
