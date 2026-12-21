# Design — Controle e Alerta de Contratos (Objetiva Atacadista)

## Objetivo
Transformar o painel estático de 123 contratos em uma aplicação web persistente, com CRUD completo, auditoria de alterações (data/hora e histórico de campos), sincronização contínua em qualquer dispositivo/acesso, identidade visual oficial da Objetiva Atacadista e exportação nativa para Excel (`.xlsx`) e CSV.

## Abordagem Escolhida
- **Produção (Hostinger):** Frontend HTML/CSS/JS puro + API REST em PHP (`api/contracts.php`) usando **SQLite** automaticamente por padrão (com seed automático dos 123 contratos) e suporte transparente a **MySQL** via variáveis de ambiente do servidor (`DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASS`).
- **Uso/Teste Local Imediato:** `server.py` (Python 3.12 stdlib + `sqlite3`) expondo exatamente a mesma API REST (`/api/contracts.php`), permitindo rodar localmente sem Node.js nem dependências externas.
- **Identidade Visual:** Paleta oficial Objetiva (`#0E2E9B`, `#000928`, `#F2F5FF`, `#00965E`), tipografia `Poppins` e logotipo em cápsula vetorial.
- **Data de Referência:** Sempre inicializada com a data real atual do sistema ao abrir a página, mantendo o seletor de simulação.
- **Exportação:** Botão dedicado **Exportar Excel (`.xlsx`)** via SheetJS (com aba de Contratos Filtrados formatada + aba Resumo por Centro de Custo e fallback automático para `.xls`/CSV UTF-8 BOM se offline) + botão **Exportar CSV**.
