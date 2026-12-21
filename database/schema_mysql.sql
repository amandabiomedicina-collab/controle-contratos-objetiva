-- ============================================================================
-- SCHEMA OFICIAL MYSQL / MARIADB — GESTÃO CONTRATUAL OBJETIVA ATACADISTA
-- Compatível com: api/contracts.php (PHP 8.0+ / Hostinger MySQL 8.0 / MariaDB)
-- Charset: utf8mb4 / Collation: utf8mb4_unicode_ci / Engine: InnoDB
-- ============================================================================
-- Como importar na Hostinger (hPanel -> Bancos de Dados -> phpMyAdmin):
--   1. Selecione o banco de dados MySQL criado na Hostinger.
--   2. Importe primeiro este arquivo (schema_mysql.sql).
--   3. Em seguida, importe o arquivo de backup de dados (backups/backup_dados_mysql_*.sql).
--   4. Configure as variáveis de ambiente DB_HOST, DB_NAME, DB_USER e DB_PASS.
-- ============================================================================

SET NAMES utf8mb4;
SET time_zone = '-03:00';

CREATE TABLE IF NOT EXISTS users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    username VARCHAR(60) NOT NULL UNIQUE,
    cpf VARCHAR(11) NOT NULL DEFAULT '',
    email VARCHAR(160) NOT NULL DEFAULT '',
    password_hash VARCHAR(255) NOT NULL,
    role VARCHAR(20) NOT NULL DEFAULT 'editor',
    status VARCHAR(20) NOT NULL DEFAULT 'approved',
    active TINYINT(1) NOT NULL DEFAULT 1,
    created_at VARCHAR(40) NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    INDEX idx_users_cpf (cpf),
    INDEX idx_users_email (email),
    INDEX idx_users_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS password_resets (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    code_hash VARCHAR(64) NOT NULL,
    expires_at INT NOT NULL,
    used TINYINT(1) NOT NULL DEFAULT 0,
    attempts INT NOT NULL DEFAULT 0,
    created_at VARCHAR(40) NOT NULL,
    INDEX idx_pr_user (user_id),
    INDEX idx_pr_exp (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
    token_hash VARCHAR(64) PRIMARY KEY,
    user_id INT NOT NULL,
    expires_at INT NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    INDEX idx_sess_user (user_id),
    INDEX idx_sess_exp (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS contracts (
    id INT AUTO_INCREMENT PRIMARY KEY,
    status VARCHAR(120) NOT NULL DEFAULT 'ATIVO',
    fornecedor VARCHAR(255) NOT NULL,
    cod VARCHAR(60) NOT NULL DEFAULT '--',
    cnpj VARCHAR(60) NOT NULL DEFAULT '--',
    objeto TEXT NOT NULL,
    cc VARCHAR(120) NOT NULL,
    tipo VARCHAR(80) NOT NULL DEFAULT 'FIXA',
    plano VARCHAR(255) NOT NULL DEFAULT 'Não informado',
    mensal DOUBLE NOT NULL DEFAULT 0,
    anual DOUBLE NULL,
    anual_obs VARCHAR(255) NOT NULL DEFAULT '',
    inicio VARCHAR(60) NOT NULL DEFAULT 'Não informado',
    termino VARCHAR(60) NOT NULL DEFAULT 'INDETERMINADO',
    denuncia VARCHAR(60) NOT NULL DEFAULT '-',
    observacoes TEXT NULL,
    pdf_name VARCHAR(255) NOT NULL DEFAULT '',
    pdf_path VARCHAR(255) NOT NULL DEFAULT '',
    summary_md LONGTEXT NULL,
    summary_provider VARCHAR(40) NOT NULL DEFAULT '',
    summary_model VARCHAR(120) NOT NULL DEFAULT '',
    summary_generated_by VARCHAR(120) NOT NULL DEFAULT '',
    summary_generated_at VARCHAR(40) NOT NULL DEFAULT '',
    created_by VARCHAR(120) NOT NULL DEFAULT 'Importação Inicial',
    updated_by VARCHAR(120) NOT NULL DEFAULT 'Importação Inicial',
    created_at VARCHAR(40) NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    INDEX idx_cc (cc),
    INDEX idx_status (status),
    INDEX idx_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS contract_files (
    id INT AUTO_INCREMENT PRIMARY KEY,
    contract_id INT NOT NULL,
    file_name VARCHAR(255) NOT NULL,
    stored_name VARCHAR(255) NOT NULL,
    doc_type VARCHAR(80) NOT NULL DEFAULT 'Contrato / Anexo',
    uploaded_by VARCHAR(120) NOT NULL DEFAULT 'Sistema',
    created_at VARCHAR(40) NOT NULL,
    INDEX idx_cf_contract (contract_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS contract_history (
    id INT AUTO_INCREMENT PRIMARY KEY,
    contract_id INT NOT NULL,
    action VARCHAR(20) NOT NULL,
    summary VARCHAR(255) NOT NULL DEFAULT '',
    changes_json LONGTEXT NOT NULL,
    user_id INT NULL,
    user_name VARCHAR(120) NOT NULL DEFAULT 'Sistema',
    created_at VARCHAR(40) NOT NULL,
    INDEX idx_hist_contract (contract_id),
    INDEX idx_hist_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS app_meta (
    meta_key VARCHAR(64) PRIMARY KEY,
    meta_value TEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
