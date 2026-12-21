<?php
declare(strict_types=1);

/**
 * API REST - Controle e Alerta de Contratos (Objetiva Atacadista)
 * - Autenticação com sessões HttpOnly e hash PBKDF2-HMAC-SHA256 (compatível com Python server.py)
 * - Gestão de usuários (admin) e auditoria completa com autoria (quem alterou + data/hora)
 * - Múltiplos PDFs por contrato (Original + Termos Aditivos/Anexos) em data/uploads/
 * - Ficha de Resumo Contratual (Versão 2.0 | Governança Administrativa) com suporte multi-motor
 *   (Google Gemini, Anthropic Claude, OpenAI) e edição manual, sem dependências externas.
 * - Suporta SQLite automaticamente (plug-and-play na Hostinger) e MySQL via variáveis de ambiente.
 */

date_default_timezone_set('America/Sao_Paulo');

const SESSION_COOKIE = 'obj_session';
const SESSION_TTL_SECONDS = 43200; // 12 horas
const PBKDF2_ITERATIONS = 120000;
const MAX_PDF_BYTES = 20 * 1024 * 1024; // 20 MB por PDF
const MAX_AI_TOTAL_BYTES = 28 * 1024 * 1024; // 28 MB somados para análise IA
const ALLOWED_EMAIL_DOMAIN = '@objetivaatacadista.com.br';
const RESET_CODE_TTL_SECONDS = 900; // 15 minutos

function setCommonHeaders(string $contentType = 'application/json; charset=utf-8'): void {
    header('Content-Type: ' . $contentType);
    header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
    header('Pragma: no-cache');
    header('X-Content-Type-Options: nosniff');
}

function sendJson(array $payload, int $status = 200): void {
    setCommonHeaders('application/json; charset=utf-8');
    http_response_code($status);
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function nowIso(): string {
    return date('Y-m-d\TH:i:sP');
}

function getEnvVar(string $name): ?string {
    $val = getenv($name);
    if ($val !== false && trim($val) !== '') {
        return trim($val);
    }
    if (isset($_ENV[$name]) && trim((string)$_ENV[$name]) !== '') {
        return trim((string)$_ENV[$name]);
    }
    if (isset($_SERVER[$name]) && trim((string)$_SERVER[$name]) !== '') {
        return trim((string)$_SERVER[$name]);
    }
    return null;
}

function getDataDir(): string {
    $dir = dirname(__DIR__) . DIRECTORY_SEPARATOR . 'data';
    if (!is_dir($dir)) {
        mkdir($dir, 0755, true);
    }
    return $dir;
}

function getUploadsDir(): string {
    $dir = getDataDir() . DIRECTORY_SEPARATOR . 'uploads';
    if (!is_dir($dir)) {
        mkdir($dir, 0755, true);
    }
    return $dir;
}

function connectDatabase(): array {
    $dbHost = getEnvVar('DB_HOST');
    $dbName = getEnvVar('DB_NAME');
    $dbUser = getEnvVar('DB_USER');
    $dbPass = getEnvVar('DB_PASS') ?? '';
    $dbPort = getEnvVar('DB_PORT') ?? '3306';

    if ($dbHost && $dbName && $dbUser) {
        $dsn = sprintf('mysql:host=%s;port=%s;dbname=%s;charset=utf8mb4', $dbHost, $dbPort, $dbName);
        $pdo = new PDO($dsn, $dbUser, $dbPass, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
        return [$pdo, 'mysql'];
    }

    $sqlitePath = getDataDir() . DIRECTORY_SEPARATOR . 'contratos.db';
    $pdo = new PDO('sqlite:' . $sqlitePath, null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
    $pdo->exec('PRAGMA journal_mode = WAL;');
    $pdo->exec('PRAGMA foreign_keys = ON;');
    return [$pdo, 'sqlite'];
}

function ensureColumnSqlite(PDO $pdo, string $table, string $col, string $def): void {
    $cols = $pdo->query("PRAGMA table_info({$table})")->fetchAll();
    foreach ($cols as $c) {
        if (($c['name'] ?? '') === $col) {
            return;
        }
    }
    $pdo->exec("ALTER TABLE {$table} ADD COLUMN {$col} {$def}");
}

function ensureColumnMysql(PDO $pdo, string $table, string $col, string $def): void {
    $stmt = $pdo->prepare("SHOW COLUMNS FROM {$table} LIKE ?");
    $stmt->execute([$col]);
    if (!$stmt->fetch()) {
        $pdo->exec("ALTER TABLE {$table} ADD COLUMN {$col} {$def}");
    }
}

function ensureSchema(PDO $pdo, string $driver): void {
    if ($driver === 'mysql') {
        $pdo->exec("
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
        ");
        $pdo->exec("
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
        ");
        $pdo->exec("
            CREATE TABLE IF NOT EXISTS sessions (
                token_hash VARCHAR(64) PRIMARY KEY,
                user_id INT NOT NULL,
                expires_at INT NOT NULL,
                created_at VARCHAR(40) NOT NULL,
                INDEX idx_sess_user (user_id),
                INDEX idx_sess_exp (expires_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        ");
        $pdo->exec("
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
        ");
        $pdo->exec("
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
        ");
        $pdo->exec("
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
        ");
        $pdo->exec("
            CREATE TABLE IF NOT EXISTS app_meta (
                meta_key VARCHAR(64) PRIMARY KEY,
                meta_value TEXT NOT NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        ");

        ensureColumnMysql($pdo, 'users', 'cpf', "VARCHAR(11) NOT NULL DEFAULT ''");
        ensureColumnMysql($pdo, 'users', 'email', "VARCHAR(160) NOT NULL DEFAULT ''");
        ensureColumnMysql($pdo, 'users', 'status', "VARCHAR(20) NOT NULL DEFAULT 'approved'");
        ensureColumnMysql($pdo, 'contracts', 'observacoes', 'TEXT NULL');
        ensureColumnMysql($pdo, 'contracts', 'pdf_name', "VARCHAR(255) NOT NULL DEFAULT ''");
        ensureColumnMysql($pdo, 'contracts', 'pdf_path', "VARCHAR(255) NOT NULL DEFAULT ''");
        ensureColumnMysql($pdo, 'contracts', 'summary_md', 'LONGTEXT NULL');
        ensureColumnMysql($pdo, 'contracts', 'summary_provider', "VARCHAR(40) NOT NULL DEFAULT ''");
        ensureColumnMysql($pdo, 'contracts', 'summary_model', "VARCHAR(120) NOT NULL DEFAULT ''");
        ensureColumnMysql($pdo, 'contracts', 'summary_generated_by', "VARCHAR(120) NOT NULL DEFAULT ''");
        ensureColumnMysql($pdo, 'contracts', 'summary_generated_at', "VARCHAR(40) NOT NULL DEFAULT ''");
        ensureColumnMysql($pdo, 'contracts', 'created_by', "VARCHAR(120) NOT NULL DEFAULT 'Importação Inicial'");
        ensureColumnMysql($pdo, 'contracts', 'updated_by', "VARCHAR(120) NOT NULL DEFAULT 'Importação Inicial'");
        ensureColumnMysql($pdo, 'contract_history', 'user_id', 'INT NULL');
        ensureColumnMysql($pdo, 'contract_history', 'user_name', "VARCHAR(120) NOT NULL DEFAULT 'Sistema'");
    } else {
        $pdo->exec("
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                username TEXT NOT NULL UNIQUE,
                cpf TEXT NOT NULL DEFAULT '',
                email TEXT NOT NULL DEFAULT '',
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'editor',
                status TEXT NOT NULL DEFAULT 'approved',
                active INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
        ");
        $pdo->exec("
            CREATE TABLE IF NOT EXISTS password_resets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                code_hash TEXT NOT NULL,
                expires_at INTEGER NOT NULL,
                used INTEGER NOT NULL DEFAULT 0,
                attempts INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
        ");
        $pdo->exec("
            CREATE TABLE IF NOT EXISTS sessions (
                token_hash TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                created_at TEXT NOT NULL
            );
        ");
        $pdo->exec("
            CREATE TABLE IF NOT EXISTS contracts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                status TEXT NOT NULL DEFAULT 'ATIVO',
                fornecedor TEXT NOT NULL,
                cod TEXT NOT NULL DEFAULT '--',
                cnpj TEXT NOT NULL DEFAULT '--',
                objeto TEXT NOT NULL,
                cc TEXT NOT NULL,
                tipo TEXT NOT NULL DEFAULT 'FIXA',
                plano TEXT NOT NULL DEFAULT 'Não informado',
                mensal REAL NOT NULL DEFAULT 0,
                anual REAL NULL,
                anual_obs TEXT NOT NULL DEFAULT '',
                inicio TEXT NOT NULL DEFAULT 'Não informado',
                termino TEXT NOT NULL DEFAULT 'INDETERMINADO',
                denuncia TEXT NOT NULL DEFAULT '-',
                observacoes TEXT NOT NULL DEFAULT '',
                pdf_name TEXT NOT NULL DEFAULT '',
                pdf_path TEXT NOT NULL DEFAULT '',
                summary_md TEXT NOT NULL DEFAULT '',
                summary_provider TEXT NOT NULL DEFAULT '',
                summary_model TEXT NOT NULL DEFAULT '',
                summary_generated_by TEXT NOT NULL DEFAULT '',
                summary_generated_at TEXT NOT NULL DEFAULT '',
                created_by TEXT NOT NULL DEFAULT 'Importação Inicial',
                updated_by TEXT NOT NULL DEFAULT 'Importação Inicial',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
        ");
        $pdo->exec("
            CREATE TABLE IF NOT EXISTS contract_files (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                contract_id INTEGER NOT NULL,
                file_name TEXT NOT NULL,
                stored_name TEXT NOT NULL,
                doc_type TEXT NOT NULL DEFAULT 'Contrato / Anexo',
                uploaded_by TEXT NOT NULL DEFAULT 'Sistema',
                created_at TEXT NOT NULL
            );
        ");
        $pdo->exec("
            CREATE TABLE IF NOT EXISTS contract_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                contract_id INTEGER NOT NULL,
                action TEXT NOT NULL,
                summary TEXT NOT NULL DEFAULT '',
                changes_json TEXT NOT NULL,
                user_id INTEGER NULL,
                user_name TEXT NOT NULL DEFAULT 'Sistema',
                created_at TEXT NOT NULL
            );
        ");
        $pdo->exec("
            CREATE TABLE IF NOT EXISTS app_meta (
                meta_key TEXT PRIMARY KEY,
                meta_value TEXT NOT NULL
            );
        ");
        $pdo->exec("CREATE INDEX IF NOT EXISTS idx_contracts_cc ON contracts(cc);");
        $pdo->exec("CREATE INDEX IF NOT EXISTS idx_contracts_updated ON contracts(updated_at);");
        $pdo->exec("CREATE INDEX IF NOT EXISTS idx_hist_contract ON contract_history(contract_id);");
        $pdo->exec("CREATE INDEX IF NOT EXISTS idx_cf_contract ON contract_files(contract_id);");
        $pdo->exec("CREATE INDEX IF NOT EXISTS idx_sess_exp ON sessions(expires_at);");

        ensureColumnSqlite($pdo, 'users', 'cpf', "TEXT NOT NULL DEFAULT ''");
        ensureColumnSqlite($pdo, 'users', 'email', "TEXT NOT NULL DEFAULT ''");
        ensureColumnSqlite($pdo, 'users', 'status', "TEXT NOT NULL DEFAULT 'approved'");
        ensureColumnSqlite($pdo, 'contracts', 'observacoes', "TEXT NOT NULL DEFAULT ''");
        ensureColumnSqlite($pdo, 'contracts', 'pdf_name', "TEXT NOT NULL DEFAULT ''");
        ensureColumnSqlite($pdo, 'contracts', 'pdf_path', "TEXT NOT NULL DEFAULT ''");
        ensureColumnSqlite($pdo, 'contracts', 'summary_md', "TEXT NOT NULL DEFAULT ''");
        ensureColumnSqlite($pdo, 'contracts', 'summary_provider', "TEXT NOT NULL DEFAULT ''");
        ensureColumnSqlite($pdo, 'contracts', 'summary_model', "TEXT NOT NULL DEFAULT ''");
        ensureColumnSqlite($pdo, 'contracts', 'summary_generated_by', "TEXT NOT NULL DEFAULT ''");
        ensureColumnSqlite($pdo, 'contracts', 'summary_generated_at', "TEXT NOT NULL DEFAULT ''");
        ensureColumnSqlite($pdo, 'contracts', 'created_by', "TEXT NOT NULL DEFAULT 'Importação Inicial'");
        ensureColumnSqlite($pdo, 'contracts', 'updated_by', "TEXT NOT NULL DEFAULT 'Importação Inicial'");
        ensureColumnSqlite($pdo, 'contract_history', 'user_id', 'INTEGER NULL');
        ensureColumnSqlite($pdo, 'contract_history', 'user_name', "TEXT NOT NULL DEFAULT 'Sistema'");
    }

    // Migra eventuais PDFs legados de contracts.pdf_path para contract_files
    $legacyRows = $pdo->query("SELECT id, pdf_name, pdf_path, updated_by, updated_at FROM contracts WHERE pdf_path IS NOT NULL AND pdf_path != ''")->fetchAll();
    foreach ($legacyRows as $lr) {
        $chk = $pdo->prepare('SELECT id FROM contract_files WHERE contract_id = ? AND stored_name = ?');
        $chk->execute([(int)$lr['id'], (string)$lr['pdf_path']]);
        if (!$chk->fetch()) {
            $ins = $pdo->prepare('INSERT INTO contract_files (contract_id, file_name, stored_name, doc_type, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?)');
            $ins->execute([
                (int)$lr['id'],
                (string)($lr['pdf_name'] ?: 'contrato.pdf'),
                (string)$lr['pdf_path'],
                'Contrato Original',
                (string)($lr['updated_by'] ?: 'Sistema'),
                (string)($lr['updated_at'] ?: nowIso()),
            ]);
        }
    }
}

function hashPassword(string $password): string {
    $salt = random_bytes(16);
    $derived = hash_pbkdf2('sha256', $password, $salt, PBKDF2_ITERATIONS, 32, true);
    return sprintf('pbkdf2_sha256$%d$%s$%s', PBKDF2_ITERATIONS, bin2hex($salt), bin2hex($derived));
}

function verifyPassword(string $password, string $stored): bool {
    $parts = explode('$', $stored);
    if (count($parts) !== 4 || $parts[0] !== 'pbkdf2_sha256') {
        return false;
    }
    $iters = (int)$parts[1];
    $salt = hex2bin($parts[2]);
    $expected = hex2bin($parts[3]);
    if ($iters < 10000 || $salt === false || $expected === false) {
        return false;
    }
    $derived = hash_pbkdf2('sha256', $password, $salt, $iters, strlen($expected), true);
    return hash_equals($expected, $derived);
}

function setSessionCookie(string $token, int $expiresAt): void {
    $isHttps = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
        || (($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https');
    setcookie(SESSION_COOKIE, $token, [
        'expires' => $expiresAt,
        'path' => '/',
        'httponly' => true,
        'samesite' => 'Lax',
        'secure' => $isHttps,
    ]);
}

function clearSessionCookie(): void {
    setcookie(SESSION_COOKIE, '', [
        'expires' => time() - 3600,
        'path' => '/',
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
}

function createSession(PDO $pdo, int $userId): void {
    $token = bin2hex(random_bytes(32));
    $hash = hash('sha256', $token);
    $expiresAt = time() + SESSION_TTL_SECONDS;
    $now = nowIso();

    $pdo->prepare('DELETE FROM sessions WHERE expires_at < ?')->execute([time()]);
    $stmt = $pdo->prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)');
    $stmt->execute([$hash, $userId, $expiresAt, $now]);
    setSessionCookie($token, $expiresAt);
}

function normalizeCpf(string $raw): string {
    return preg_replace('/\D+/', '', $raw) ?? '';
}

function isValidCpf(string $cpf): bool {
    $cpf = normalizeCpf($cpf);
    if (strlen($cpf) !== 11 || preg_match('/^(\d)\1{10}$/', $cpf)) {
        return false;
    }
    for ($t = 9; $t < 11; $t++) {
        $sum = 0;
        for ($c = 0; $c < $t; $c++) {
            $sum += (int)$cpf[$c] * (($t + 1) - $c);
        }
        $digit = ((10 * $sum) % 11) % 10;
        if ((int)$cpf[$t] !== $digit) {
            return false;
        }
    }
    return true;
}

function formatCpf(string $cpf): string {
    $d = normalizeCpf($cpf);
    if (strlen($d) !== 11) {
        return $cpf;
    }
    return substr($d, 0, 3) . '.' . substr($d, 3, 3) . '.' . substr($d, 6, 3) . '-' . substr($d, 9, 2);
}

function normalizeCorporateEmail(string $raw): string {
    return strtolower(trim($raw));
}

function isValidCorporateEmail(string $email): bool {
    $email = normalizeCorporateEmail($email);
    if (!filter_var($email, FILTER_VALIDATE_EMAIL)) {
        return false;
    }
    return str_ends_with($email, ALLOWED_EMAIL_DOMAIN);
}

function sendRecoveryEmail(string $toEmail, string $userName, string $code): array {
    $subject = 'Código de Recuperação de Senha — Objetiva Contratos';
    $body = "Olá, {$userName}!\n\n"
        . "Recebemos uma solicitação de recuperação de senha no Painel de Controle de Contratos da Objetiva Atacadista.\n\n"
        . "Seu código de verificação é: {$code}\n"
        . "Este código é válido por 15 minutos e pode ser utilizado apenas uma vez.\n\n"
        . "Se você não solicitou esta alteração, ignore este e-mail.\n\n"
        . "Governança Administrativa · Objetiva Atacadista da Construção";

    $fromEmail = getEnvVar('SMTP_FROM') ?? (getEnvVar('SMTP_USER') ?? 'noreply@objetivaatacadista.com.br');
    $smtpHost = getEnvVar('SMTP_HOST');
    $smtpPort = (int)(getEnvVar('SMTP_PORT') ?? '587');
    $smtpUser = getEnvVar('SMTP_USER');
    $smtpPass = getEnvVar('SMTP_PASS');

    if ($smtpHost && $smtpUser && $smtpPass) {
        $scheme = $smtpPort === 465 ? 'ssl://' : '';
        $fp = @fsockopen($scheme . $smtpHost, $smtpPort, $errno, $errstr, 12);
        if ($fp) {
            $read = static function () use ($fp): string {
                $resp = '';
                while (($line = fgets($fp, 515)) !== false) {
                    $resp .= $line;
                    if (strlen($line) >= 4 && $line[3] === ' ') {
                        break;
                    }
                }
                return $resp;
            };
            $cmd = static function (string $c) use ($fp, $read): string {
                fwrite($fp, $c . "\r\n");
                return $read();
            };
            $read();
            $cmd('EHLO objetivaatacadista.com.br');
            if ($smtpPort === 587) {
                $cmd('STARTTLS');
                @stream_socket_enable_crypto($fp, true, STREAM_CRYPTO_METHOD_TLS_CLIENT);
                $cmd('EHLO objetivaatacadista.com.br');
            }
            $cmd('AUTH LOGIN');
            $cmd(base64_encode($smtpUser));
            $authResp = $cmd(base64_encode($smtpPass));
            if (str_starts_with($authResp, '235')) {
                $cmd("MAIL FROM:<{$fromEmail}>");
                $cmd("RCPT TO:<{$toEmail}>");
                $cmd('DATA');
                $msg = "From: Objetiva Contratos <{$fromEmail}>\r\n"
                    . "To: {$toEmail}\r\n"
                    . "Subject: =?UTF-8?B?" . base64_encode($subject) . "?=\r\n"
                    . "MIME-Version: 1.0\r\n"
                    . "Content-Type: text/plain; charset=UTF-8\r\n\r\n"
                    . $body . "\r\n.";
                $dataResp = $cmd($msg);
                $cmd('QUIT');
                fclose($fp);
                if (str_starts_with($dataResp, '250')) {
                    return ['sent' => true, 'method' => 'smtp'];
                }
            } else {
                fclose($fp);
            }
        }
    }

    if (function_exists('mail')) {
        $headers = "From: Objetiva Contratos <{$fromEmail}>\r\nContent-Type: text/plain; charset=UTF-8\r\n";
        if (@mail($toEmail, '=?UTF-8?B?' . base64_encode($subject) . '?=', $body, $headers)) {
            return ['sent' => true, 'method' => 'php-mail'];
        }
    }

    error_log("[Objetiva Contratos - Recuperação de Senha] Código para {$toEmail}: {$code}");
    return ['sent' => false, 'method' => 'none'];
}

function getPendingUsersCount(PDO $pdo): int {
    return (int)$pdo->query("SELECT COUNT(*) FROM users WHERE status = 'pending'")->fetchColumn();
}

function getCurrentUser(PDO $pdo): ?array {
    $token = $_COOKIE[SESSION_COOKIE] ?? '';
    if (!is_string($token) || strlen($token) < 32) {
        return null;
    }
    $hash = hash('sha256', $token);
    $stmt = $pdo->prepare("
        SELECT u.id, u.name, u.username, u.cpf, u.email, u.role, u.status, u.active, s.expires_at
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?
    ");
    $stmt->execute([$hash]);
    $row = $stmt->fetch();
    if (!$row) {
        return null;
    }
    if ((int)$row['expires_at'] < time() || (int)$row['active'] !== 1 || ($row['status'] ?? 'approved') !== 'approved') {
        $pdo->prepare('DELETE FROM sessions WHERE token_hash = ?')->execute([$hash]);
        clearSessionCookie();
        return null;
    }
    return [
        'id' => (int)$row['id'],
        'name' => (string)$row['name'],
        'username' => (string)$row['username'],
        'cpf' => formatCpf((string)($row['cpf'] ?: $row['username'])),
        'email' => (string)($row['email'] ?? ''),
        'role' => (string)$row['role'],
    ];
}

function requireAuth(PDO $pdo): array {
    $user = getCurrentUser($pdo);
    if (!$user) {
        sendJson(['error' => 'Sessão expirada ou não autenticada. Faça login para continuar.', 'auth_required' => true], 401);
    }
    return $user;
}

function setMeta(PDO $pdo, string $driver, string $key, string $value): void {
    if ($driver === 'mysql') {
        $stmt = $pdo->prepare('INSERT INTO app_meta (meta_key, meta_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE meta_value = VALUES(meta_value)');
        $stmt->execute([$key, $value]);
    } else {
        $stmt = $pdo->prepare('INSERT INTO app_meta (meta_key, meta_value) VALUES (?, ?) ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value');
        $stmt->execute([$key, $value]);
    }
}

function getMeta(PDO $pdo, string $key): ?string {
    $stmt = $pdo->prepare('SELECT meta_value FROM app_meta WHERE meta_key = ?');
    $stmt->execute([$key]);
    $row = $stmt->fetch();
    return $row ? (string)$row['meta_value'] : null;
}

function touchVersion(PDO $pdo, string $driver, ?string $ts = null): array {
    $now = $ts ?? nowIso();
    $ver = sprintf('%s-%s', time(), bin2hex(random_bytes(3)));
    setMeta($pdo, $driver, 'last_updated', $now);
    setMeta($pdo, $driver, 'version', $ver);
    return ['last_updated' => $now, 'version' => $ver];
}

function seedIfNeeded(PDO $pdo, string $driver): void {
    if (getMeta($pdo, 'seeded_v1') === '1') {
        return;
    }
    $count = (int)$pdo->query('SELECT COUNT(*) FROM contracts')->fetchColumn();
    if ($count > 0) {
        setMeta($pdo, $driver, 'seeded_v1', '1');
        if (!getMeta($pdo, 'version')) {
            touchVersion($pdo, $driver);
        }
        return;
    }

    $seedFile = getDataDir() . DIRECTORY_SEPARATOR . 'seed_contracts.json';
    if (!is_file($seedFile)) {
        return;
    }
    $items = json_decode((string)file_get_contents($seedFile), true);
    if (!is_array($items)) {
        return;
    }

    $now = nowIso();
    $pdo->beginTransaction();
    try {
        $stmt = $pdo->prepare("
            INSERT INTO contracts (
                id, status, fornecedor, cod, cnpj, objeto, cc, tipo, plano,
                mensal, anual, anual_obs, inicio, termino, denuncia, observacoes,
                pdf_name, pdf_path, summary_md, summary_provider, summary_model,
                summary_generated_by, summary_generated_at, created_by, updated_by, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', '', '', '', '', 'Importação Inicial', 'Importação Inicial', ?, ?)
        ");
        foreach ($items as $item) {
            $stmt->execute([
                (int)$item['id'],
                (string)($item['status'] ?? 'ATIVO'),
                (string)($item['fornecedor'] ?? ''),
                (string)($item['cod'] ?? '--'),
                (string)($item['cnpj'] ?? '--'),
                (string)($item['objeto'] ?? ''),
                (string)($item['cc'] ?? 'ADMINISTRATIVO'),
                (string)($item['tipo'] ?? 'FIXA'),
                (string)($item['plano'] ?? 'Não informado'),
                isset($item['mensal']) && $item['mensal'] !== null ? (float)$item['mensal'] : 0.0,
                isset($item['anual']) && $item['anual'] !== null ? (float)$item['anual'] : null,
                (string)($item['anualObs'] ?? ''),
                (string)($item['inicio'] ?? 'Não informado'),
                (string)($item['termino'] ?? 'INDETERMINADO'),
                (string)($item['denuncia'] ?? '-'),
                (string)($item['observacoes'] ?? ''),
                $now,
                $now,
            ]);
        }
        setMeta($pdo, $driver, 'seeded_v1', '1');
        touchVersion($pdo, $driver, $now);
        $pdo->commit();
    } catch (Throwable $e) {
        if ($pdo->inTransaction()) {
            $pdo->rollBack();
        }
        throw $e;
    }
}

function getAllFilesGrouped(PDO $pdo): array {
    $rows = $pdo->query('SELECT id, contract_id, file_name, stored_name, doc_type, uploaded_by, created_at FROM contract_files ORDER BY id ASC')->fetchAll();
    $map = [];
    foreach ($rows as $r) {
        $safe = basename((string)$r['stored_name']);
        if (!is_file(getUploadsDir() . DIRECTORY_SEPARATOR . $safe)) {
            continue;
        }
        $cid = (int)$r['contract_id'];
        $map[$cid][] = [
            'id' => (int)$r['id'],
            'file_name' => (string)$r['file_name'],
            'doc_type' => (string)$r['doc_type'],
            'uploaded_by' => (string)$r['uploaded_by'],
            'created_at' => (string)$r['created_at'],
        ];
    }
    return $map;
}

function getContractFiles(PDO $pdo, int $contractId): array {
    $stmt = $pdo->prepare('SELECT id, contract_id, file_name, stored_name, doc_type, uploaded_by, created_at FROM contract_files WHERE contract_id = ? ORDER BY id ASC');
    $stmt->execute([$contractId]);
    $out = [];
    foreach ($stmt->fetchAll() as $r) {
        $safe = basename((string)$r['stored_name']);
        if (!is_file(getUploadsDir() . DIRECTORY_SEPARATOR . $safe)) {
            continue;
        }
        $out[] = [
            'id' => (int)$r['id'],
            'file_name' => (string)$r['file_name'],
            'stored_name' => $safe,
            'doc_type' => (string)$r['doc_type'],
            'uploaded_by' => (string)$r['uploaded_by'],
            'created_at' => (string)$r['created_at'],
        ];
    }
    return $out;
}

function rowToContract(array $row, array $files = []): array {
    $publicFiles = array_map(static function (array $f): array {
        return [
            'id' => (int)$f['id'],
            'file_name' => (string)$f['file_name'],
            'doc_type' => (string)$f['doc_type'],
            'uploaded_by' => (string)$f['uploaded_by'],
            'created_at' => (string)$f['created_at'],
        ];
    }, $files);

    $firstName = !empty($publicFiles) ? $publicFiles[0]['file_name'] : '';
    $summaryMd = (string)($row['summary_md'] ?? '');

    return [
        'id' => (int)$row['id'],
        'status' => (string)$row['status'],
        'fornecedor' => (string)$row['fornecedor'],
        'cod' => (string)$row['cod'],
        'cnpj' => (string)$row['cnpj'],
        'objeto' => (string)$row['objeto'],
        'cc' => (string)$row['cc'],
        'tipo' => (string)$row['tipo'],
        'plano' => (string)$row['plano'],
        'mensal' => (float)$row['mensal'],
        'anual' => $row['anual'] === null ? null : (float)$row['anual'],
        'anualObs' => (string)$row['anual_obs'],
        'inicio' => (string)$row['inicio'],
        'termino' => (string)$row['termino'],
        'denuncia' => (string)$row['denuncia'],
        'observacoes' => (string)($row['observacoes'] ?? ''),
        'files' => $publicFiles,
        'pdf_name' => $firstName,
        'has_pdf' => !empty($publicFiles),
        'has_summary' => trim($summaryMd) !== '',
        'summary_provider' => (string)($row['summary_provider'] ?? ''),
        'summary_model' => (string)($row['summary_model'] ?? ''),
        'summary_generated_by' => (string)($row['summary_generated_by'] ?? ''),
        'summary_generated_at' => (string)($row['summary_generated_at'] ?? ''),
        'created_by' => (string)($row['created_by'] ?? 'Importação Inicial'),
        'updated_by' => (string)($row['updated_by'] ?? 'Importação Inicial'),
        'created_at' => (string)$row['created_at'],
        'updated_at' => (string)$row['updated_at'],
    ];
}

function sanitizeText($val, string $fallback = '', int $maxLen = 500): string {
    $s = trim((string)($val ?? ''));
    if ($s === '') {
        return $fallback;
    }
    if (function_exists('mb_substr')) {
        return mb_substr($s, 0, $maxLen, 'UTF-8');
    }
    return substr($s, 0, $maxLen);
}

function sanitizeUsername(string $u): string {
    $u = strtolower(trim($u));
    return preg_replace('/[^a-z0-9._-]/', '', $u) ?? '';
}

function parseNullableFloat($val): ?float {
    if ($val === null || $val === '') {
        return null;
    }
    if (is_numeric($val)) {
        return round((float)$val, 2);
    }
    $clean = str_replace(['R$', ' ', '.'], '', (string)$val);
    $clean = str_replace(',', '.', $clean);
    return is_numeric($clean) ? round((float)$clean, 2) : null;
}

function validateAndNormalizePayload(array $data): array {
    $fornecedor = sanitizeText($data['fornecedor'] ?? '', '', 255);
    $objeto = sanitizeText($data['objeto'] ?? '', '', 1000);
    $cc = sanitizeText($data['cc'] ?? '', '', 120);

    if ($fornecedor === '') {
        sendJson(['error' => 'O campo Fornecedor é obrigatório.'], 422);
    }
    if ($objeto === '') {
        sendJson(['error' => 'O campo Objeto do Contrato é obrigatório.'], 422);
    }
    if ($cc === '') {
        sendJson(['error' => 'O campo Centro de Custo é obrigatório.'], 422);
    }

    $mensal = parseNullableFloat($data['mensal'] ?? 0);
    if ($mensal === null || $mensal < 0) {
        $mensal = 0.0;
    }
    $anual = parseNullableFloat($data['anual'] ?? null);
    if ($anual !== null && $anual < 0) {
        $anual = 0.0;
    }

    return [
        'status' => sanitizeText($data['status'] ?? 'ATIVO', 'ATIVO', 120),
        'fornecedor' => $fornecedor,
        'cod' => sanitizeText($data['cod'] ?? '--', '--', 60),
        'cnpj' => sanitizeText($data['cnpj'] ?? '--', '--', 60),
        'objeto' => $objeto,
        'cc' => $cc,
        'tipo' => sanitizeText($data['tipo'] ?? 'FIXA', 'FIXA', 80),
        'plano' => sanitizeText($data['plano'] ?? 'Não informado', 'Não informado', 255),
        'mensal' => $mensal,
        'anual' => $anual,
        'anual_obs' => sanitizeText($data['anualObs'] ?? ($data['anual_obs'] ?? ''), '', 255),
        'inicio' => sanitizeText($data['inicio'] ?? 'Não informado', 'Não informado', 60),
        'termino' => sanitizeText($data['termino'] ?? 'INDETERMINADO', 'INDETERMINADO', 60),
        'denuncia' => sanitizeText($data['denuncia'] ?? '-', '-', 60),
        'observacoes' => sanitizeText($data['observacoes'] ?? '', '', 2000),
    ];
}

function collectUploadedPdfs(): array {
    $collected = [];
    foreach (['pdf_files', 'pdf_file'] as $field) {
        if (!isset($_FILES[$field])) {
            continue;
        }
        $f = $_FILES[$field];
        if (is_array($f['name'])) {
            $count = count($f['name']);
            for ($i = 0; $i < $count; $i++) {
                $err = (int)($f['error'][$i] ?? UPLOAD_ERR_NO_FILE);
                if ($err === UPLOAD_ERR_NO_FILE) {
                    continue;
                }
                $collected[] = [
                    'name' => (string)$f['name'][$i],
                    'tmp_name' => (string)$f['tmp_name'][$i],
                    'error' => $err,
                    'size' => (int)$f['size'][$i],
                ];
            }
        } else {
            $err = (int)($f['error'] ?? UPLOAD_ERR_NO_FILE);
            if ($err !== UPLOAD_ERR_NO_FILE) {
                $collected[] = [
                    'name' => (string)$f['name'],
                    'tmp_name' => (string)$f['tmp_name'],
                    'error' => $err,
                    'size' => (int)$f['size'],
                ];
            }
        }
    }
    return $collected;
}

function saveUploadedPdfs(PDO $pdo, int $contractId, string $docType, string $uploadedBy, string $ts): array {
    $files = collectUploadedPdfs();
    $saved = [];
    foreach ($files as $file) {
        if ($file['error'] !== UPLOAD_ERR_OK) {
            sendJson(['error' => 'Falha ao receber o arquivo PDF. Verifique o tamanho máximo (20 MB).'], 400);
        }
        if ($file['size'] <= 0 || $file['size'] > MAX_PDF_BYTES) {
            sendJson(['error' => 'Cada arquivo PDF deve ter até 20 MB.'], 422);
        }
        $origName = basename($file['name'] ?: 'contrato.pdf');
        $origName = preg_replace('/[^\p{L}\p{N}\s._()-]/u', '_', $origName) ?: 'contrato.pdf';
        if (strtolower(pathinfo($origName, PATHINFO_EXTENSION)) !== 'pdf') {
            sendJson(['error' => 'Apenas arquivos no formato PDF (.pdf) são permitidos.'], 422);
        }

        $fh = fopen($file['tmp_name'], 'rb');
        $magic = $fh ? fread($fh, 5) : '';
        if ($fh) {
            fclose($fh);
        }
        if ($magic !== '%PDF-') {
            sendJson(['error' => "O arquivo '{$origName}' não possui assinatura válida de PDF."], 422);
        }

        $storedName = sprintf('contrato_%d_%s_%s.pdf', $contractId, date('YmdHis'), bin2hex(random_bytes(4)));
        $destPath = getUploadsDir() . DIRECTORY_SEPARATOR . $storedName;
        if (!move_uploaded_file($file['tmp_name'], $destPath)) {
            if (!rename($file['tmp_name'], $destPath)) {
                sendJson(['error' => 'Não foi possível salvar o arquivo PDF no servidor.'], 500);
            }
        }

        $stmt = $pdo->prepare('INSERT INTO contract_files (contract_id, file_name, stored_name, doc_type, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?)');
        $stmt->execute([$contractId, $origName, $storedName, $docType, $uploadedBy, $ts]);
        $saved[] = ['id' => (int)$pdo->lastInsertId(), 'file_name' => $origName, 'stored_name' => $storedName];
    }
    return $saved;
}

function removePdfFile(?string $storedName): void {
    if (!$storedName) {
        return;
    }
    $full = getUploadsDir() . DIRECTORY_SEPARATOR . basename($storedName);
    if (is_file($full)) {
        @unlink($full);
    }
}

function syncLegacyPdfColumns(PDO $pdo, int $contractId): void {
    $files = getContractFiles($pdo, $contractId);
    $firstName = !empty($files) ? $files[0]['file_name'] : '';
    $firstPath = !empty($files) ? $files[0]['stored_name'] : '';
    $pdo->prepare('UPDATE contracts SET pdf_name = ?, pdf_path = ? WHERE id = ?')
        ->execute([$firstName, $firstPath, $contractId]);
}

function recordHistory(PDO $pdo, int $contractId, string $action, string $summary, array $changes, array $user, string $ts): void {
    $stmt = $pdo->prepare('INSERT INTO contract_history (contract_id, action, summary, changes_json, user_id, user_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    $stmt->execute([
        $contractId,
        $action,
        $summary,
        json_encode($changes, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
        $user['id'] ?? null,
        $user['name'] ?? 'Sistema',
        $ts,
    ]);
}

function readRequestBody(): array {
    $ct = strtolower((string)($_SERVER['CONTENT_TYPE'] ?? ''));
    if (str_contains($ct, 'multipart/form-data') || str_contains($ct, 'application/x-www-form-urlencoded')) {
        return $_POST;
    }
    $raw = file_get_contents('php://input');
    if ($raw !== false && trim($raw) !== '') {
        $decoded = json_decode($raw, true);
        if (is_array($decoded)) {
            return $decoded;
        }
    }
    return [];
}

// ==================== MULTI-MOTOR IA (GEMINI / CLAUDE / OPENAI) ====================
function maskApiKey(?string $key): string {
    if (!$key || strlen($key) < 6) {
        return '';
    }
    return '••••••' . substr($key, -4);
}

function resolveProviderKey(PDO $pdo, string $provider): array {
    $envMap = [
        'gemini' => 'GEMINI_API_KEY',
        'claude' => 'ANTHROPIC_API_KEY',
        'openai' => 'OPENAI_API_KEY',
    ];
    $metaMap = [
        'gemini' => 'ai_key_gemini',
        'claude' => 'ai_key_claude',
        'openai' => 'ai_key_openai',
    ];
    $envKey = getEnvVar($envMap[$provider] ?? '');
    if ($envKey) {
        return ['key' => $envKey, 'source' => 'env'];
    }
    $dbKey = getMeta($pdo, $metaMap[$provider] ?? '');
    if ($dbKey && trim($dbKey) !== '') {
        return ['key' => trim($dbKey), 'source' => 'db'];
    }
    return ['key' => null, 'source' => 'none'];
}

function defaultModelFor(string $provider): string {
    if ($provider === 'claude') {
        return getEnvVar('ANTHROPIC_MODEL') ?? 'claude-sonnet-4-20250514';
    }
    if ($provider === 'openai') {
        return getEnvVar('OPENAI_MODEL') ?? 'gpt-4.1';
    }
    return getEnvVar('GEMINI_MODEL') ?? 'gemini-2.5-flash';
}

function loadIntelligenceConfig(PDO $pdo): array {
    $intelDir = getDataDir() . DIRECTORY_SEPARATOR . 'intelligence';
    $manifestPath = $intelDir . DIRECTORY_SEPARATOR . 'manifest.json';
    $legacyPromptPath = getDataDir() . DIRECTORY_SEPARATOR . 'prompt_resumo_v2.md';
    $fallbackPrompt = is_file($legacyPromptPath)
        ? (string)file_get_contents($legacyPromptPath)
        : 'Atue como especialista em Gestão, Análise e Governança Contratual e produza uma FICHA DE RESUMO CONTRATUAL completa com rastreabilidade de cláusula e página.';

    $versions = [];
    $manifestActive = '2.0.0';
    if (is_file($manifestPath)) {
        $decoded = json_decode((string)file_get_contents($manifestPath), true);
        if (is_array($decoded)) {
            $versions = is_array($decoded['versions'] ?? null) ? $decoded['versions'] : [];
            $manifestActive = (string)($decoded['active_version'] ?? '2.1.0');
        }
    }

    $validMap = [];
    foreach ($versions as $v) {
        if (is_array($v) && !empty($v['version'])) {
            $validMap[(string)$v['version']] = $v;
        }
    }

    $savedVer = trim((string)(getMeta($pdo, 'ai_prompt_version') ?? ''));
    if ($savedVer !== '' && isset($validMap[$savedVer])) {
        $chosenVer = $savedVer;
    } elseif (isset($validMap[$manifestActive])) {
        $chosenVer = $manifestActive;
    } elseif (!empty($validMap)) {
        $chosenVer = (string)array_key_first($validMap);
    } else {
        $chosenVer = '2.0.0';
    }

    $chosen = $validMap[$chosenVer] ?? null;
    if ($chosen) {
        $sysPath = $intelDir . DIRECTORY_SEPARATOR . basename((string)($chosen['system_prompt_file'] ?? ''));
        $sysPrompt = is_file($sysPath) ? (string)file_get_contents($sysPath) : $fallbackPrompt;
        $refName = $chosen['reference_template_file'] ?? null;
        $hasRef = false;
        if (!empty($refName)) {
            $refPath = $intelDir . DIRECTORY_SEPARATOR . basename((string)$refName);
            if (is_file($refPath)) {
                $refMd = trim((string)file_get_contents($refPath));
                $hasRef = true;
                $sysPrompt = rtrim($sysPrompt) . "\n\n---\n\n"
                    . "## 10. MODELO-PADRÃO DE REFERÊNCIA OBRIGATÓRIO (VERSÃO {$chosenVer})\n\n"
                    . "Siga RIGOROSAMENTE o padrão visual, a hierarquia de títulos, as tabelas Markdown, o estilo de **Referência:** ao final de cada seção, o tom executivo de Governança Administrativa e o bloco **OBSERVAÇÃO FINAL** / **Data da análise** / **Área responsável: Governança Administrativa** demonstrados no modelo-padrão abaixo.\n\n"
                    . "**REGRA CRÍTICA ANTI-CONTAMINAÇÃO:** O exemplo abaixo serve EXCLUSIVAMENTE como modelo de estrutura, profundidade e formatação. JAMAIS copie dados, CNPJs, datas, valores, nomes ou cláusulas da DCI para contratos de outros fornecedores. Extraia 100% dos fatos exclusivamente dos documentos PDF anexados ao contrato analisado.\n\n"
                    . "```markdown\n{$refMd}\n```\n";
            }
        }

        $verList = [];
        foreach ($versions as $v) {
            if (!is_array($v) || empty($v['version'])) continue;
            $verList[] = [
                'version' => (string)$v['version'],
                'released_at' => (string)($v['released_at'] ?? ''),
                'label' => (string)($v['label'] ?? ('v' . $v['version'])),
                'changelog' => (string)($v['changelog'] ?? ''),
                'has_reference_template' => !empty($v['reference_template_file']),
            ];
        }

        return [
            'active_version' => $chosenVer,
            'active_label' => (string)($chosen['label'] ?? ('v' . $chosenVer)),
            'changelog' => (string)($chosen['changelog'] ?? ''),
            'has_reference_template' => $hasRef,
            'system_prompt' => $sysPrompt,
            'versions' => $verList,
        ];
    }

    return [
        'active_version' => '2.0.0',
        'active_label' => 'v2.0.0 — Diretrizes Base',
        'changelog' => '',
        'has_reference_template' => false,
        'system_prompt' => $fallbackPrompt,
        'versions' => [[
            'version' => '2.0.0',
            'released_at' => '2026-12-17',
            'label' => 'v2.0.0 — Diretrizes Base',
            'changelog' => '',
            'has_reference_template' => false,
        ]],
    ];
}

function getAiStatus(PDO $pdo): array {
    $selected = getMeta($pdo, 'ai_provider') ?: (getEnvVar('AI_PROVIDER') ?: '');
    $providers = ['gemini', 'claude', 'openai'];
    $info = [];
    foreach ($providers as $p) {
        $res = resolveProviderKey($pdo, $p);
        $model = getMeta($pdo, 'ai_model_' . $p) ?: defaultModelFor($p);
        $info[$p] = [
            'configured' => $res['key'] !== null,
            'source' => $res['source'],
            'masked' => maskApiKey($res['key']),
            'model' => $model,
        ];
    }

    if (!in_array($selected, $providers, true) || !$info[$selected]['configured']) {
        $selected = 'gemini';
        foreach ($providers as $p) {
            if ($info[$p]['configured']) {
                $selected = $p;
                break;
            }
        }
    }

    $intel = loadIntelligenceConfig($pdo);

    return [
        'active_provider' => $selected,
        'active_model' => $info[$selected]['model'],
        'ai_ready' => $info[$selected]['configured'],
        'providers' => $info,
        'intelligence' => [
            'active_version' => $intel['active_version'],
            'active_label' => $intel['active_label'],
            'changelog' => $intel['changelog'],
            'has_reference_template' => $intel['has_reference_template'],
            'versions' => $intel['versions'],
        ],
    ];
}

function buildSummaryPrompts(PDO $pdo, array $contract, array $files): array {
    $intel = loadIntelligenceConfig($pdo);
    $systemPrompt = $intel['system_prompt'];

    $fileListTxt = implode("\n", array_map(static function (array $f, int $idx): string {
        return sprintf('%d. %s (%s)', $idx + 1, $f['file_name'], $f['doc_type']);
    }, $files, array_keys($files)));

    $todayBr = date('d/m/Y');
    $userPrompt = "Data da análise: {$todayBr}\n"
        . "Versão do Módulo de Inteligência Contratual: v{$intel['active_version']}\n\n"
        . "Dados cadastrados atualmente no painel da Objetiva Atacadista (use apenas como referência de conferência cruzada; prevalece o que estiver expresso nos documentos PDF anexados — sinalize qualquer divergência!):\n"
        . "- Fornecedor: {$contract['fornecedor']} (CNPJ/CPF: {$contract['cnpj']})\n"
        . "- Objeto cadastrado: {$contract['objeto']}\n"
        . "- Centro de Custo: {$contract['cc']} | Status: {$contract['status']}\n"
        . "- Valor Mensal cadastrado: R$ " . number_format((float)$contract['mensal'], 2, ',', '.') . "\n"
        . "- Vigência cadastrada: {$contract['inicio']} até {$contract['termino']} | Prazo Denúncia: {$contract['denuncia']}\n\n"
        . "Documentos PDF anexados para leitura integral:\n{$fileListTxt}\n\n"
        . "Elabore agora a **FICHA DE RESUMO CONTRATUAL** seguindo RIGOROSAMENTE o modelo-padrão versionado, todas as 13 seções, diretrizes, tabelas Markdown, linha de **Referência:** por seção, bloco **OBSERVAÇÃO FINAL** e expressões obrigatórias (\"INFORMAÇÃO NÃO LOCALIZADA\" e \"NECESSITA DE CONFIRMAÇÃO\").";

    return [$systemPrompt, $userPrompt, $intel['active_version']];
}

function httpPostJson(string $url, array $headers, array $payload, int $timeoutSec = 120): array {
    $json = json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_POSTFIELDS => $json,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => $timeoutSec,
            CURLOPT_CONNECTTIMEOUT => 15,
        ]);
        $respBody = curl_exec($ch);
        $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $err = curl_error($ch);
        curl_close($ch);
        if ($respBody === false) {
            throw new RuntimeException('Falha de conexão com a API de IA: ' . $err);
        }
        return [$code, (string)$respBody];
    }

    $ctx = stream_context_create([
        'http' => [
            'method' => 'POST',
            'header' => implode("\r\n", $headers),
            'content' => $json,
            'timeout' => $timeoutSec,
            'ignore_errors' => true,
        ],
    ]);
    $respBody = @file_get_contents($url, false, $ctx);
    $code = 500;
    if (isset($http_response_header[0]) && preg_match('/\s(\d{3})\s/', $http_response_header[0], $m)) {
        $code = (int)$m[1];
    }
    if ($respBody === false) {
        throw new RuntimeException('Falha de conexão HTTPS com a API de IA.');
    }
    return [$code, (string)$respBody];
}

function callAiForContractSummary(PDO $pdo, array $contract, array $files): array {
    $status = getAiStatus($pdo);
    if (!$status['ai_ready']) {
        sendJson([
            'error' => 'Nenhum motor de IA está configurado ainda. Peça ao Administrador para configurar a chave (Gemini, Claude ou OpenAI) em "Configurar IA" ou use a edição manual.',
            'ai_unconfigured' => true,
        ], 400);
    }

    $provider = $status['active_provider'];
    $model = $status['active_model'];
    $keyRes = resolveProviderKey($pdo, $provider);
    $apiKey = $keyRes['key'];

    $totalBytes = 0;
    $encodedDocs = [];
    foreach ($files as $f) {
        $fullPath = getUploadsDir() . DIRECTORY_SEPARATOR . basename($f['stored_name']);
        if (!is_file($fullPath)) {
            continue;
        }
        $bytes = file_get_contents($fullPath);
        if ($bytes === false) {
            continue;
        }
        $totalBytes += strlen($bytes);
        if ($totalBytes > MAX_AI_TOTAL_BYTES) {
            sendJson(['error' => 'Os PDFs anexados somam mais de 28 MB. Remova arquivos redundantes ou compacte os PDFs antes de analisar.'], 422);
        }
        $encodedDocs[] = [
            'file_name' => $f['file_name'],
            'b64' => base64_encode($bytes),
        ];
    }

    if (empty($encodedDocs)) {
        sendJson(['error' => 'Anexe pelo menos um arquivo PDF ao contrato antes de gerar o resumo com IA.'], 422);
    }

    [$systemPrompt, $userPrompt, $promptVer] = buildSummaryPrompts($pdo, $contract, $files);
    $modelTag = "{$model} · prompt v{$promptVer}";

    if ($provider === 'gemini') {
        $parts = [];
        foreach ($encodedDocs as $doc) {
            $parts[] = [
                'inline_data' => [
                    'mime_type' => 'application/pdf',
                    'data' => $doc['b64'],
                ],
            ];
        }
        $parts[] = ['text' => $userPrompt];

        $url = sprintf('https://generativelanguage.googleapis.com/v1beta/models/%s:generateContent?key=%s', rawurlencode($model), rawurlencode($apiKey));
        $payload = [
            'system_instruction' => ['parts' => [['text' => $systemPrompt]]],
            'contents' => [['role' => 'user', 'parts' => $parts]],
            'generationConfig' => ['temperature' => 0.15, 'maxOutputTokens' => 8192],
        ];
        [$code, $raw] = httpPostJson($url, ['Content-Type: application/json'], $payload);
        $decoded = json_decode($raw, true);
        if ($code < 200 || $code >= 300) {
            $msg = $decoded['error']['message'] ?? "Erro HTTP {$code} na API do Gemini.";
            sendJson(['error' => 'Erro ao consultar Gemini: ' . $msg], 502);
        }
        $text = '';
        foreach ($decoded['candidates'][0]['content']['parts'] ?? [] as $p) {
            if (isset($p['text'])) {
                $text .= $p['text'];
            }
        }
        if (trim($text) === '') {
            sendJson(['error' => 'O Gemini retornou uma resposta vazia.'], 502);
        }
        return ['summary_md' => trim($text), 'provider' => 'gemini', 'model' => $modelTag];
    }

    if ($provider === 'claude') {
        $content = [];
        foreach ($encodedDocs as $doc) {
            $content[] = [
                'type' => 'document',
                'source' => [
                    'type' => 'base64',
                    'media_type' => 'application/pdf',
                    'data' => $doc['b64'],
                ],
            ];
        }
        $content[] = ['type' => 'text', 'text' => $userPrompt];

        $payload = [
            'model' => $model,
            'max_tokens' => 8192,
            'temperature' => 0.15,
            'system' => $systemPrompt,
            'messages' => [['role' => 'user', 'content' => $content]],
        ];
        $headers = [
            'Content-Type: application/json',
            'x-api-key: ' . $apiKey,
            'anthropic-version: 2023-06-01',
        ];
        [$code, $raw] = httpPostJson('https://api.anthropic.com/v1/messages', $headers, $payload);
        $decoded = json_decode($raw, true);
        if ($code < 200 || $code >= 300) {
            $msg = $decoded['error']['message'] ?? "Erro HTTP {$code} na API do Claude.";
            sendJson(['error' => 'Erro ao consultar Claude: ' . $msg], 502);
        }
        $text = '';
        foreach ($decoded['content'] ?? [] as $blk) {
            if (($blk['type'] ?? '') === 'text') {
                $text .= (string)$blk['text'];
            }
        }
        if (trim($text) === '') {
            sendJson(['error' => 'O Claude retornou uma resposta vazia.'], 502);
        }
        return ['summary_md' => trim($text), 'provider' => 'claude', 'model' => $modelTag];
    }

    // OpenAI Responses API
    $inputContent = [];
    foreach ($encodedDocs as $doc) {
        $inputContent[] = [
            'type' => 'input_file',
            'filename' => $doc['file_name'],
            'file_data' => 'data:application/pdf;base64,' . $doc['b64'],
        ];
    }
    $inputContent[] = ['type' => 'input_text', 'text' => $userPrompt];

    $payload = [
        'model' => $model,
        'instructions' => $systemPrompt,
        'input' => [['role' => 'user', 'content' => $inputContent]],
        'temperature' => 0.15,
    ];
    $headers = [
        'Content-Type: application/json',
        'Authorization: Bearer ' . $apiKey,
    ];
    [$code, $raw] = httpPostJson('https://api.openai.com/v1/responses', $headers, $payload);
    $decoded = json_decode($raw, true);
    if ($code < 200 || $code >= 300) {
        $msg = $decoded['error']['message'] ?? "Erro HTTP {$code} na API da OpenAI.";
        sendJson(['error' => 'Erro ao consultar OpenAI: ' . $msg], 502);
    }
    $text = (string)($decoded['output_text'] ?? '');
    if ($text === '') {
        foreach ($decoded['output'] ?? [] as $outItem) {
            foreach ($outItem['content'] ?? [] as $c) {
                if (isset($c['text'])) {
                    $text .= (string)$c['text'];
                }
            }
        }
    }
    if (trim($text) === '') {
        sendJson(['error' => 'A OpenAI retornou uma resposta vazia.'], 502);
    }
    return ['summary_md' => trim($text), 'provider' => 'openai', 'model' => $modelTag];
}

try {
    [$pdo, $driver] = connectDatabase();
    ensureSchema($pdo, $driver);
    seedIfNeeded($pdo, $driver);

    $method = strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET');
    $body = in_array($method, ['POST', 'PUT', 'PATCH', 'DELETE'], true) ? readRequestBody() : [];

    if ($method === 'POST' && isset($body['_method'])) {
        $override = strtoupper((string)$body['_method']);
        if (in_array($override, ['PUT', 'DELETE'], true)) {
            $method = $override;
        }
    }

    // ==================== ROTAS DE AUTENTICAÇÃO ====================
    if (isset($_GET['auth'])) {
        $authAction = (string)$_GET['auth'];
        $userCount = (int)$pdo->query('SELECT COUNT(*) FROM users')->fetchColumn();

        if ($authAction === 'me' && $method === 'GET') {
            $user = getCurrentUser($pdo);
            sendJson([
                'authenticated' => $user !== null,
                'needs_setup' => $userCount === 0,
                'user' => $user,
                'pending_users_count' => ($user && $user['role'] === 'admin') ? getPendingUsersCount($pdo) : 0,
                'storage' => $driver,
            ]);
        }

        if ($authAction === 'setup' && $method === 'POST') {
            if ($userCount > 0) {
                sendJson(['error' => 'O administrador inicial já foi configurado. Faça login pelo CPF.'], 409);
            }
            $name = sanitizeText($body['name'] ?? '', '', 120);
            $cpf = normalizeCpf((string)($body['cpf'] ?? ($body['username'] ?? '')));
            $email = normalizeCorporateEmail((string)($body['email'] ?? ''));
            $password = (string)($body['password'] ?? '');

            if ($name === '') {
                sendJson(['error' => 'Informe seu nome completo.'], 422);
            }
            if (!isValidCpf($cpf)) {
                sendJson(['error' => 'Informe um CPF válido (11 dígitos).'], 422);
            }
            if (!isValidCorporateEmail($email)) {
                sendJson(['error' => 'Informe um e-mail corporativo válido do domínio @objetivaatacadista.com.br.'], 422);
            }
            if (strlen($password) < 6) {
                sendJson(['error' => 'A senha deve ter pelo menos 6 caracteres.'], 422);
            }

            $now = nowIso();
            $stmt = $pdo->prepare("INSERT INTO users (name, username, cpf, email, password_hash, role, status, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'admin', 'approved', 1, ?, ?)");
            $stmt->execute([$name, $cpf, $cpf, $email, hashPassword($password), $now, $now]);
            $uid = (int)$pdo->lastInsertId();
            createSession($pdo, $uid);

            sendJson([
                'authenticated' => true,
                'user' => ['id' => $uid, 'name' => $name, 'username' => $cpf, 'cpf' => formatCpf($cpf), 'email' => $email, 'role' => 'admin'],
                'pending_users_count' => 0,
            ], 201);
        }

        if ($authAction === 'register' && $method === 'POST') {
            if ($userCount === 0) {
                sendJson(['error' => 'Configure primeiro a conta Administradora inicial.'], 409);
            }
            $name = sanitizeText($body['name'] ?? '', '', 120);
            $cpf = normalizeCpf((string)($body['cpf'] ?? ''));
            $email = normalizeCorporateEmail((string)($body['email'] ?? ''));
            $password = (string)($body['password'] ?? '');

            if ($name === '') {
                sendJson(['error' => 'Informe seu nome completo.'], 422);
            }
            if (!isValidCpf($cpf)) {
                sendJson(['error' => 'Informe um CPF válido (11 dígitos).'], 422);
            }
            if (!isValidCorporateEmail($email)) {
                sendJson(['error' => 'Apenas e-mails corporativos @objetivaatacadista.com.br são permitidos.'], 422);
            }
            if (strlen($password) < 6) {
                sendJson(['error' => 'A senha deve ter pelo menos 6 caracteres.'], 422);
            }

            $chk = $pdo->prepare('SELECT id, status FROM users WHERE cpf = ? OR username = ? OR email = ?');
            $chk->execute([$cpf, $cpf, $email]);
            $exists = $chk->fetch();
            if ($exists) {
                if (($exists['status'] ?? '') === 'pending') {
                    sendJson(['error' => 'Já existe uma solicitação pendente para este CPF/e-mail. Aguarde a liberação do Administrador.'], 409);
                }
                sendJson(['error' => 'Este CPF ou e-mail já está cadastrado no painel.'], 409);
            }

            $now = nowIso();
            $stmt = $pdo->prepare("INSERT INTO users (name, username, cpf, email, password_hash, role, status, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'editor', 'pending', 0, ?, ?)");
            $stmt->execute([$name, $cpf, $cpf, $email, hashPassword($password), $now, $now]);

            sendJson([
                'ok' => true,
                'pending' => true,
                'message' => 'Solicitação enviada com sucesso! Aguarde o Administrador liberar o seu acesso.',
            ], 201);
        }

        if ($authAction === 'login' && $method === 'POST') {
            $rawLogin = (string)($body['cpf'] ?? ($body['username'] ?? ''));
            $cpf = normalizeCpf($rawLogin);
            $password = (string)($body['password'] ?? '');

            if ($cpf === '') {
                sendJson(['error' => 'Informe seu CPF para entrar.'], 422);
            }

            $stmt = $pdo->prepare('SELECT * FROM users WHERE cpf = ? OR username = ? LIMIT 1');
            $stmt->execute([$cpf, $cpf]);
            $row = $stmt->fetch();

            if (!$row || !verifyPassword($password, (string)$row['password_hash'])) {
                sendJson(['error' => 'CPF ou senha inválidos.'], 401);
            }

            $uStatus = (string)($row['status'] ?? 'approved');
            if ($uStatus === 'pending') {
                sendJson(['error' => 'Seu acesso ainda está aguardando liberação pelo Administrador.'], 403);
            }
            if ($uStatus === 'rejected') {
                sendJson(['error' => 'Sua solicitação de acesso não foi aprovada. Procure o Administrador.'], 403);
            }
            if ((int)$row['active'] !== 1 || $uStatus !== 'approved') {
                sendJson(['error' => 'Seu acesso está desativado. Procure o Administrador.'], 403);
            }

            createSession($pdo, (int)$row['id']);
            sendJson([
                'authenticated' => true,
                'user' => [
                    'id' => (int)$row['id'],
                    'name' => (string)$row['name'],
                    'username' => (string)$row['username'],
                    'cpf' => formatCpf((string)($row['cpf'] ?: $row['username'])),
                    'email' => (string)($row['email'] ?? ''),
                    'role' => (string)$row['role'],
                ],
                'pending_users_count' => $row['role'] === 'admin' ? getPendingUsersCount($pdo) : 0,
            ]);
        }

        if ($authAction === 'forgot_password' && $method === 'POST') {
            $cpf = normalizeCpf((string)($body['cpf'] ?? ''));
            $email = normalizeCorporateEmail((string)($body['email'] ?? ''));
            if (!isValidCpf($cpf)) {
                sendJson(['error' => 'Informe um CPF válido.'], 422);
            }
            if (!isValidCorporateEmail($email)) {
                sendJson(['error' => 'Informe seu e-mail corporativo @objetivaatacadista.com.br.'], 422);
            }

            $stmt = $pdo->prepare('SELECT id, name, email, status, active FROM users WHERE (cpf = ? OR username = ?) AND LOWER(email) = ? LIMIT 1');
            $stmt->execute([$cpf, $cpf, $email]);
            $row = $stmt->fetch();

            $mailInfo = ['sent' => true, 'method' => 'none'];
            if ($row && (int)$row['active'] === 1 && ($row['status'] ?? 'approved') === 'approved') {
                $code = str_pad((string)random_int(0, 999999), 6, '0', STR_PAD_LEFT);
                $codeHash = hash('sha256', $code);
                $expiresAt = time() + RESET_CODE_TTL_SECONDS;
                $now = nowIso();
                $pdo->prepare('DELETE FROM password_resets WHERE user_id = ? OR expires_at < ?')->execute([(int)$row['id'], time()]);
                $pdo->prepare('INSERT INTO password_resets (user_id, code_hash, expires_at, used, attempts, created_at) VALUES (?, ?, ?, 0, 0, ?)')
                    ->execute([(int)$row['id'], $codeHash, $expiresAt, $now]);
                $mailInfo = sendRecoveryEmail((string)$row['email'], (string)$row['name'], $code);
            }

            $msg = $mailInfo['sent']
                ? 'Se o CPF e o e-mail @objetivaatacadista.com.br corresponderem a uma conta ativa, enviamos um código de 6 dígitos válido por 15 minutos.'
                : 'Código gerado, porém o servidor local ainda está sem SMTP configurado para envio automático. Peça a redefinição ao Administrador ou configure SMTP na Hostinger.';
            sendJson(['ok' => true, 'email_dispatched' => $mailInfo['sent'], 'message' => $msg]);
        }

        if ($authAction === 'reset_password' && $method === 'POST') {
            $cpf = normalizeCpf((string)($body['cpf'] ?? ''));
            $code = preg_replace('/\D+/', '', (string)($body['code'] ?? '')) ?? '';
            $nextPass = (string)($body['new_password'] ?? '');

            if (!isValidCpf($cpf) || strlen($code) !== 6) {
                sendJson(['error' => 'Informe um CPF válido e o código de 6 dígitos recebido no e-mail.'], 422);
            }
            if (strlen($nextPass) < 6) {
                sendJson(['error' => 'A nova senha deve ter pelo menos 6 caracteres.'], 422);
            }

            $uStmt = $pdo->prepare('SELECT id FROM users WHERE cpf = ? OR username = ? LIMIT 1');
            $uStmt->execute([$cpf, $cpf]);
            $uRow = $uStmt->fetch();
            if (!$uRow) {
                sendJson(['error' => 'Código inválido ou expirado.'], 400);
            }
            $uid = (int)$uRow['id'];

            $rStmt = $pdo->prepare('SELECT * FROM password_resets WHERE user_id = ? AND used = 0 ORDER BY id DESC LIMIT 1');
            $rStmt->execute([$uid]);
            $resetRow = $rStmt->fetch();
            if (!$resetRow || (int)$resetRow['expires_at'] < time() || (int)$resetRow['attempts'] >= 5) {
                sendJson(['error' => 'Código expirado ou bloqueado por excesso de tentativas. Solicite um novo código.'], 400);
            }

            if (!hash_equals((string)$resetRow['code_hash'], hash('sha256', $code))) {
                $pdo->prepare('UPDATE password_resets SET attempts = attempts + 1 WHERE id = ?')->execute([(int)$resetRow['id']]);
                sendJson(['error' => 'Código de verificação incorreto.'], 400);
            }

            $now = nowIso();
            $pdo->beginTransaction();
            $pdo->prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')->execute([hashPassword($nextPass), $now, $uid]);
            $pdo->prepare('UPDATE password_resets SET used = 1 WHERE id = ?')->execute([(int)$resetRow['id']]);
            $pdo->prepare('DELETE FROM sessions WHERE user_id = ?')->execute([$uid]);
            $pdo->commit();

            sendJson(['ok' => true, 'message' => 'Senha redefinida com sucesso! Faça login usando seu CPF e a nova senha.']);
        }

        if ($authAction === 'logout' && $method === 'POST') {
            $token = $_COOKIE[SESSION_COOKIE] ?? '';
            if (is_string($token) && $token !== '') {
                $pdo->prepare('DELETE FROM sessions WHERE token_hash = ?')->execute([hash('sha256', $token)]);
            }
            clearSessionCookie();
            sendJson(['ok' => true]);
        }

        if ($authAction === 'change_password' && $method === 'POST') {
            $user = requireAuth($pdo);
            $current = (string)($body['current_password'] ?? '');
            $next = (string)($body['new_password'] ?? '');

            if (strlen($next) < 6) {
                sendJson(['error' => 'A nova senha deve ter pelo menos 6 caracteres.'], 422);
            }
            $stmt = $pdo->prepare('SELECT password_hash FROM users WHERE id = ?');
            $stmt->execute([$user['id']]);
            $row = $stmt->fetch();
            if (!$row || !verifyPassword($current, (string)$row['password_hash'])) {
                sendJson(['error' => 'Senha atual incorreta.'], 401);
            }
            $pdo->prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
                ->execute([hashPassword($next), nowIso(), $user['id']]);
            sendJson(['ok' => true]);
        }

        sendJson(['error' => 'Ação de autenticação inválida.'], 400);
    }

    // ==================== EXIGE LOGIN DAQUI EM DIANTE ====================
    $currentUser = requireAuth($pdo);

    // ==================== CONFIGURAÇÃO DE IA (ADMIN) ====================
    if (isset($_GET['ai_config']) && $_GET['ai_config'] === '1') {
        if ($currentUser['role'] !== 'admin') {
            sendJson(['error' => 'Apenas administradores podem configurar o motor de IA.'], 403);
        }
        if ($method === 'GET') {
            sendJson(getAiStatus($pdo));
        }
        if ($method === 'POST') {
            $provider = (string)($body['provider'] ?? 'gemini');
            if (!in_array($provider, ['gemini', 'claude', 'openai'], true)) {
                sendJson(['error' => 'Provedor de IA inválido.'], 422);
            }
            setMeta($pdo, $driver, 'ai_provider', $provider);

            if (isset($body['prompt_version']) && trim((string)$body['prompt_version']) !== '') {
                $pver = trim((string)$body['prompt_version']);
                $intelNow = loadIntelligenceConfig($pdo);
                $validVers = array_column($intelNow['versions'], 'version');
                if (in_array($pver, $validVers, true)) {
                    setMeta($pdo, $driver, 'ai_prompt_version', $pver);
                }
            }

            foreach (['gemini', 'claude', 'openai'] as $p) {
                if (isset($body['model_' . $p]) && trim((string)$body['model_' . $p]) !== '') {
                    setMeta($pdo, $driver, 'ai_model_' . $p, sanitizeText($body['model_' . $p], defaultModelFor($p), 120));
                }
                if (isset($body['clear_key_' . $p]) && $body['clear_key_' . $p]) {
                    setMeta($pdo, $driver, 'ai_key_' . $p, '');
                } elseif (isset($body['key_' . $p]) && trim((string)$body['key_' . $p]) !== '') {
                    setMeta($pdo, $driver, 'ai_key_' . $p, trim((string)$body['key_' . $p]));
                }
            }
            sendJson(getAiStatus($pdo));
        }
        sendJson(['error' => 'Método não suportado.'], 405);
    }

    // ==================== FICHA DE RESUMO CONTRATUAL ====================
    if (isset($_GET['summary']) && $_GET['summary'] === '1') {
        $cid = isset($_GET['id']) ? (int)$_GET['id'] : (int)($body['id'] ?? 0);
        if ($cid <= 0) {
            sendJson(['error' => 'ID do contrato inválido.'], 400);
        }
        $stmt = $pdo->prepare('SELECT * FROM contracts WHERE id = ?');
        $stmt->execute([$cid]);
        $cRow = $stmt->fetch();
        if (!$cRow) {
            sendJson(['error' => 'Contrato não encontrado.'], 404);
        }
        $files = getContractFiles($pdo, $cid);
        $aiStatus = getAiStatus($pdo);

        if ($method === 'GET') {
            sendJson([
                'contract_id' => $cid,
                'fornecedor' => (string)$cRow['fornecedor'],
                'summary_md' => (string)($cRow['summary_md'] ?? ''),
                'provider' => (string)($cRow['summary_provider'] ?? ''),
                'model' => (string)($cRow['summary_model'] ?? ''),
                'generated_by' => (string)($cRow['summary_generated_by'] ?? ''),
                'generated_at' => (string)($cRow['summary_generated_at'] ?? ''),
                'files' => array_map(static function (array $f): array {
                    return [
                        'id' => $f['id'],
                        'file_name' => $f['file_name'],
                        'doc_type' => $f['doc_type'],
                    ];
                }, $files),
                'ai_ready' => $aiStatus['ai_ready'],
                'active_provider' => $aiStatus['active_provider'],
                'active_model' => $aiStatus['active_model'],
            ]);
        }

        if ($method === 'POST') {
            $mode = (string)($body['mode'] ?? 'generate');
            $now = nowIso();

            if ($mode === 'manual') {
                $md = trim((string)($body['summary_md'] ?? ''));
                $provider = $md === '' ? '' : 'manual';
                $model = $md === '' ? '' : 'Edição Manual';

                $pdo->beginTransaction();
                $pdo->prepare('UPDATE contracts SET summary_md = ?, summary_provider = ?, summary_model = ?, summary_generated_by = ?, summary_generated_at = ?, updated_by = ?, updated_at = ? WHERE id = ?')
                    ->execute([$md, $provider, $model, $currentUser['name'], $md === '' ? '' : $now, $currentUser['name'], $now, $cid]);
                recordHistory($pdo, $cid, 'UPDATE', $md === '' ? 'Ficha de Resumo Contratual removida' : 'Ficha de Resumo Contratual salva manualmente', ['Ficha de Resumo' => ['de' => (string)($cRow['summary_provider'] ?: 'Sem resumo'), 'para' => $provider ?: 'Sem resumo']], $currentUser, $now);
                $meta = touchVersion($pdo, $driver, $now);
                $pdo->commit();

                sendJson([
                    'contract_id' => $cid,
                    'summary_md' => $md,
                    'provider' => $provider,
                    'model' => $model,
                    'generated_by' => $currentUser['name'],
                    'generated_at' => $md === '' ? '' : $now,
                    'last_updated' => $meta['last_updated'],
                    'version' => $meta['version'],
                ]);
            }

            // Geração automática com IA lendo os PDFs anexados
            $aiResult = callAiForContractSummary($pdo, $cRow, $files);
            $pdo->beginTransaction();
            $pdo->prepare('UPDATE contracts SET summary_md = ?, summary_provider = ?, summary_model = ?, summary_generated_by = ?, summary_generated_at = ?, updated_by = ?, updated_at = ? WHERE id = ?')
                ->execute([
                    $aiResult['summary_md'],
                    $aiResult['provider'],
                    $aiResult['model'],
                    $currentUser['name'],
                    $now,
                    $currentUser['name'],
                    $now,
                    $cid,
                ]);
            $summaryTitle = sprintf('Ficha de Resumo Contratual gerada via IA (%s / %s)', strtoupper($aiResult['provider']), $aiResult['model']);
            recordHistory($pdo, $cid, 'UPDATE', $summaryTitle, ['Ficha de Resumo' => ['de' => (string)($cRow['summary_provider'] ?: 'Sem resumo'), 'para' => $aiResult['provider'] . ' (' . $aiResult['model'] . ')']], $currentUser, $now);
            $meta = touchVersion($pdo, $driver, $now);
            $pdo->commit();

            sendJson([
                'contract_id' => $cid,
                'summary_md' => $aiResult['summary_md'],
                'provider' => $aiResult['provider'],
                'model' => $aiResult['model'],
                'generated_by' => $currentUser['name'],
                'generated_at' => $now,
                'last_updated' => $meta['last_updated'],
                'version' => $meta['version'],
            ]);
        }

        sendJson(['error' => 'Método não suportado para resumo.'], 405);
    }

    // ==================== GESTÃO DE USUÁRIOS (ADMIN) ====================
    if (isset($_GET['users']) && $_GET['users'] === '1') {
        if ($currentUser['role'] !== 'admin') {
            sendJson(['error' => 'Apenas administradores podem gerenciar usuários.'], 403);
        }

        if ($method === 'GET') {
            $rows = $pdo->query("SELECT id, name, username, cpf, email, role, status, active, created_at, updated_at FROM users ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id ASC")->fetchAll();
            $users = array_map(static function (array $r): array {
                return [
                    'id' => (int)$r['id'],
                    'name' => (string)$r['name'],
                    'username' => (string)$r['username'],
                    'cpf' => formatCpf((string)($r['cpf'] ?: $r['username'])),
                    'email' => (string)($r['email'] ?? ''),
                    'role' => (string)$r['role'],
                    'status' => (string)($r['status'] ?? 'approved'),
                    'active' => (int)$r['active'] === 1,
                    'created_at' => (string)$r['created_at'],
                    'updated_at' => (string)$r['updated_at'],
                ];
            }, $rows);
            sendJson(['users' => $users, 'pending_users_count' => getPendingUsersCount($pdo)]);
        }

        if ($method === 'POST') {
            $name = sanitizeText($body['name'] ?? '', '', 120);
            $cpf = normalizeCpf((string)($body['cpf'] ?? ($body['username'] ?? '')));
            $email = normalizeCorporateEmail((string)($body['email'] ?? ''));
            $password = (string)($body['password'] ?? '');
            $role = ($body['role'] ?? 'editor') === 'admin' ? 'admin' : 'editor';

            if ($name === '') {
                sendJson(['error' => 'Informe o nome completo.'], 422);
            }
            if (!isValidCpf($cpf)) {
                sendJson(['error' => 'Informe um CPF válido (11 dígitos).'], 422);
            }
            if (!isValidCorporateEmail($email)) {
                sendJson(['error' => 'O e-mail deve ser do domínio @objetivaatacadista.com.br.'], 422);
            }
            if (strlen($password) < 6) {
                sendJson(['error' => 'A senha deve ter pelo menos 6 caracteres.'], 422);
            }
            $chk = $pdo->prepare('SELECT id FROM users WHERE cpf = ? OR username = ? OR LOWER(email) = ?');
            $chk->execute([$cpf, $cpf, $email]);
            if ($chk->fetch()) {
                sendJson(['error' => 'Este CPF ou e-mail já está cadastrado.'], 409);
            }

            $now = nowIso();
            $stmt = $pdo->prepare("INSERT INTO users (name, username, cpf, email, password_hash, role, status, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'approved', 1, ?, ?)");
            $stmt->execute([$name, $cpf, $cpf, $email, hashPassword($password), $role, $now, $now]);
            sendJson(['ok' => true, 'id' => (int)$pdo->lastInsertId(), 'pending_users_count' => getPendingUsersCount($pdo)], 201);
        }

        if ($method === 'PUT') {
            $uid = (int)($body['id'] ?? ($_GET['id'] ?? 0));
            if ($uid <= 0) {
                sendJson(['error' => 'Usuário inválido.'], 400);
            }
            $rowStmt = $pdo->prepare('SELECT * FROM users WHERE id = ?');
            $rowStmt->execute([$uid]);
            $target = $rowStmt->fetch();
            if (!$target) {
                sendJson(['error' => 'Usuário não encontrado.'], 404);
            }

            $name = sanitizeText($body['name'] ?? $target['name'], (string)$target['name'], 120);
            $role = ($body['role'] ?? $target['role']) === 'admin' ? 'admin' : 'editor';
            $status = (string)($body['status'] ?? ($target['status'] ?? 'approved'));
            if (!in_array($status, ['approved', 'pending', 'rejected', 'disabled'], true)) {
                $status = 'approved';
            }
            $active = isset($body['active']) ? ($body['active'] ? 1 : 0) : ($status === 'approved' ? 1 : 0);
            if ($status === 'approved' && !isset($body['active'])) {
                $active = 1;
            }
            if ($active === 0 && $status === 'approved') {
                $status = 'disabled';
            }
            if ($active === 1 && $status === 'disabled') {
                $status = 'approved';
            }

            if ($uid === $currentUser['id'] && ($active === 0 || $role !== 'admin' || $status !== 'approved')) {
                sendJson(['error' => 'Você não pode desativar ou remover seu próprio perfil de administrador.'], 422);
            }

            $now = nowIso();
            $newPass = (string)($body['password'] ?? '');
            if ($newPass !== '') {
                if (strlen($newPass) < 6) {
                    sendJson(['error' => 'A nova senha deve ter pelo menos 6 caracteres.'], 422);
                }
                $pdo->prepare('UPDATE users SET name = ?, role = ?, status = ?, active = ?, password_hash = ?, updated_at = ? WHERE id = ?')
                    ->execute([$name, $role, $status, $active, hashPassword($newPass), $now, $uid]);
            } else {
                $pdo->prepare('UPDATE users SET name = ?, role = ?, status = ?, active = ?, updated_at = ? WHERE id = ?')
                    ->execute([$name, $role, $status, $active, $now, $uid]);
            }
            if ($active === 0 || $status !== 'approved') {
                $pdo->prepare('DELETE FROM sessions WHERE user_id = ?')->execute([$uid]);
            }
            sendJson(['ok' => true, 'pending_users_count' => getPendingUsersCount($pdo)]);
        }

        sendJson(['error' => 'Método não suportado para usuários.'], 405);
    }

    // ==================== DOWNLOAD / ABERTURA DE PDF ====================
    if ($method === 'GET' && isset($_GET['file']) && $_GET['file'] === '1') {
        $fileId = isset($_GET['file_id']) ? (int)$_GET['file_id'] : 0;
        $contractId = isset($_GET['id']) ? (int)$_GET['id'] : 0;

        if ($fileId > 0) {
            $stmt = $pdo->prepare('SELECT file_name, stored_name FROM contract_files WHERE id = ?');
            $stmt->execute([$fileId]);
            $row = $stmt->fetch();
        } elseif ($contractId > 0) {
            $stmt = $pdo->prepare('SELECT file_name, stored_name FROM contract_files WHERE contract_id = ? ORDER BY id ASC LIMIT 1');
            $stmt->execute([$contractId]);
            $row = $stmt->fetch();
        } else {
            sendJson(['error' => 'Parâmetro de arquivo inválido.'], 400);
        }

        if (!$row || empty($row['stored_name'])) {
            sendJson(['error' => 'PDF não encontrado para este contrato.'], 404);
        }
        $fullPath = getUploadsDir() . DIRECTORY_SEPARATOR . basename((string)$row['stored_name']);
        if (!is_file($fullPath)) {
            sendJson(['error' => 'Arquivo físico PDF não encontrado no servidor.'], 404);
        }

        $displayName = str_replace(['"', "\r", "\n"], '', (string)($row['file_name'] ?: 'contrato.pdf'));
        $disposition = (isset($_GET['download']) && $_GET['download'] === '1') ? 'attachment' : 'inline';

        setCommonHeaders('application/pdf');
        header(sprintf('Content-Disposition: %s; filename="%s"', $disposition, $displayName));
        header('Content-Length: ' . (string)filesize($fullPath));
        readfile($fullPath);
        exit;
    }

    // ==================== CONTRATOS & HISTÓRICO ====================
    if ($method === 'GET') {
        if (isset($_GET['meta']) && $_GET['meta'] === '1') {
            $count = (int)$pdo->query('SELECT COUNT(*) FROM contracts')->fetchColumn();
            sendJson([
                'last_updated' => getMeta($pdo, 'last_updated') ?? nowIso(),
                'version' => getMeta($pdo, 'version') ?? '0',
                'count' => $count,
                'pending_users_count' => $currentUser['role'] === 'admin' ? getPendingUsersCount($pdo) : 0,
                'storage' => $driver,
            ]);
        }

        if (isset($_GET['history']) && $_GET['history'] === '1') {
            $id = isset($_GET['id']) ? (int)$_GET['id'] : 0;
            if ($id > 0) {
                $stmt = $pdo->prepare('SELECT id, contract_id, action, summary, changes_json, user_name, created_at FROM contract_history WHERE contract_id = ? ORDER BY id DESC LIMIT 100');
                $stmt->execute([$id]);
            } else {
                $stmt = $pdo->query('SELECT id, contract_id, action, summary, changes_json, user_name, created_at FROM contract_history ORDER BY id DESC LIMIT 100');
            }
            $rows = $stmt->fetchAll();
            $history = array_map(static function (array $r): array {
                $decoded = json_decode((string)$r['changes_json'], true);
                return [
                    'id' => (int)$r['id'],
                    'contract_id' => (int)$r['contract_id'],
                    'action' => (string)$r['action'],
                    'summary' => (string)$r['summary'],
                    'changes' => is_array($decoded) ? $decoded : [],
                    'user_name' => (string)($r['user_name'] ?: 'Sistema'),
                    'created_at' => (string)$r['created_at'],
                ];
            }, $rows);
            sendJson(['history' => $history]);
        }

        $filesMap = getAllFilesGrouped($pdo);
        $rows = $pdo->query('SELECT * FROM contracts ORDER BY id ASC')->fetchAll();
        $contracts = array_map(static function (array $r) use ($filesMap): array {
            return rowToContract($r, $filesMap[(int)$r['id']] ?? []);
        }, $rows);
        sendJson([
            'contracts' => $contracts,
            'last_updated' => getMeta($pdo, 'last_updated') ?? nowIso(),
            'version' => getMeta($pdo, 'version') ?? '0',
            'storage' => $driver,
        ]);
    }

    if ($method === 'POST') {
        $item = validateAndNormalizePayload($body);
        $docType = sanitizeText($body['pdf_doc_type'] ?? 'Contrato Original', 'Contrato Original', 80);
        $now = nowIso();

        $pdo->beginTransaction();
        $stmt = $pdo->prepare("
            INSERT INTO contracts (
                status, fornecedor, cod, cnpj, objeto, cc, tipo, plano,
                mensal, anual, anual_obs, inicio, termino, denuncia, observacoes,
                pdf_name, pdf_path, summary_md, summary_provider, summary_model,
                summary_generated_by, summary_generated_at, created_by, updated_by, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', '', '', '', '', ?, ?, ?, ?)
        ");
        $stmt->execute([
            $item['status'], $item['fornecedor'], $item['cod'], $item['cnpj'], $item['objeto'],
            $item['cc'], $item['tipo'], $item['plano'], $item['mensal'], $item['anual'],
            $item['anual_obs'], $item['inicio'], $item['termino'], $item['denuncia'],
            $item['observacoes'], $currentUser['name'], $currentUser['name'], $now, $now,
        ]);
        $newId = (int)$pdo->lastInsertId();

        $savedPdfs = saveUploadedPdfs($pdo, $newId, $docType, $currentUser['name'], $now);
        syncLegacyPdfColumns($pdo, $newId);

        $pdfNames = array_map(static fn($x) => $x['file_name'], $savedPdfs);
        $summary = 'Contrato criado: ' . $item['fornecedor'] . (!empty($pdfNames) ? ' (PDFs: ' . implode(', ', $pdfNames) . ')' : '');
        recordHistory($pdo, $newId, 'CREATE', $summary, $item, $currentUser, $now);
        $meta = touchVersion($pdo, $driver, $now);
        $pdo->commit();

        $getStmt = $pdo->prepare('SELECT * FROM contracts WHERE id = ?');
        $getStmt->execute([$newId]);
        sendJson([
            'contract' => rowToContract($getStmt->fetch(), getContractFiles($pdo, $newId)),
            'last_updated' => $meta['last_updated'],
            'version' => $meta['version'],
        ], 201);
    }

    if ($method === 'PUT') {
        $id = isset($_GET['id']) ? (int)$_GET['id'] : (int)($body['id'] ?? 0);
        if ($id <= 0) {
            sendJson(['error' => 'ID do contrato inválido.'], 400);
        }
        $oldStmt = $pdo->prepare('SELECT * FROM contracts WHERE id = ?');
        $oldStmt->execute([$id]);
        $oldRow = $oldStmt->fetch();
        if (!$oldRow) {
            sendJson(['error' => 'Contrato não encontrado.'], 404);
        }

        $item = validateAndNormalizePayload($body);
        $docType = sanitizeText($body['pdf_doc_type'] ?? 'Termo Aditivo / Anexo', 'Termo Aditivo / Anexo', 80);
        $now = nowIso();

        $beforeFiles = getContractFiles($pdo, $id);
        $beforeNames = array_map(static fn($f) => $f['file_name'], $beforeFiles);
        $filesToDeleteOnDisk = [];

        $removeIdsRaw = trim((string)($body['remove_file_ids'] ?? ''));
        $removeIds = [];
        if ($removeIdsRaw !== '') {
            foreach (explode(',', $removeIdsRaw) as $part) {
                $fid = (int)trim($part);
                if ($fid > 0) {
                    $removeIds[] = $fid;
                }
            }
        }
        if ((string)($body['remove_pdf'] ?? '') === '1') {
            foreach ($beforeFiles as $bf) {
                $removeIds[] = $bf['id'];
            }
        }
        $removeIds = array_values(array_unique($removeIds));

        $pdo->beginTransaction();
        foreach ($removeIds as $fid) {
            $fStmt = $pdo->prepare('SELECT stored_name FROM contract_files WHERE id = ? AND contract_id = ?');
            $fStmt->execute([$fid, $id]);
            $fRow = $fStmt->fetch();
            if ($fRow) {
                $filesToDeleteOnDisk[] = (string)$fRow['stored_name'];
                $pdo->prepare('DELETE FROM contract_files WHERE id = ? AND contract_id = ?')->execute([$fid, $id]);
            }
        }

        saveUploadedPdfs($pdo, $id, $docType, $currentUser['name'], $now);
        syncLegacyPdfColumns($pdo, $id);

        $afterFiles = getContractFiles($pdo, $id);
        $afterNames = array_map(static fn($f) => $f['file_name'], $afterFiles);

        $fieldLabels = [
            'status' => 'Status', 'fornecedor' => 'Fornecedor', 'cod' => 'Código', 'cnpj' => 'CNPJ/CPF',
            'objeto' => 'Objeto', 'cc' => 'Centro de Custo', 'tipo' => 'Tipo', 'plano' => 'Plano Financeiro',
            'mensal' => 'Valor Mensal', 'anual' => 'Valor Anual', 'anual_obs' => 'Obs. Anual',
            'inicio' => 'Data Início', 'termino' => 'Data Término', 'denuncia' => 'Prazo Denúncia', 'observacoes' => 'Observações',
        ];
        $diff = [];
        foreach ($fieldLabels as $col => $label) {
            $before = $oldRow[$col] ?? '';
            $after = $item[$col];
            if ($col === 'mensal' || $col === 'anual') {
                $bNum = $before === null || $before === '' ? null : round((float)$before, 2);
                $aNum = $after === null ? null : round((float)$after, 2);
                if ($bNum !== $aNum) {
                    $diff[$label] = ['de' => $bNum, 'para' => $aNum];
                }
            } elseif ((string)$before !== (string)$after) {
                $diff[$label] = ['de' => (string)$before, 'para' => (string)$after];
            }
        }
        if (implode(', ', $beforeNames) !== implode(', ', $afterNames)) {
            $diff['Anexos PDF'] = [
                'de' => !empty($beforeNames) ? implode(', ', $beforeNames) : 'Sem anexo',
                'para' => !empty($afterNames) ? implode(', ', $afterNames) : 'Sem anexo',
            ];
        }

        $upd = $pdo->prepare("
            UPDATE contracts
            SET status = ?, fornecedor = ?, cod = ?, cnpj = ?, objeto = ?, cc = ?, tipo = ?,
                plano = ?, mensal = ?, anual = ?, anual_obs = ?, inicio = ?, termino = ?, denuncia = ?,
                observacoes = ?, updated_by = ?, updated_at = ?
            WHERE id = ?
        ");
        $upd->execute([
            $item['status'], $item['fornecedor'], $item['cod'], $item['cnpj'], $item['objeto'],
            $item['cc'], $item['tipo'], $item['plano'], $item['mensal'], $item['anual'],
            $item['anual_obs'], $item['inicio'], $item['termino'], $item['denuncia'],
            $item['observacoes'], $currentUser['name'], $now, $id,
        ]);

        if (!empty($diff)) {
            recordHistory($pdo, $id, 'UPDATE', 'Campos alterados: ' . implode(', ', array_keys($diff)), $diff, $currentUser, $now);
        }
        $meta = touchVersion($pdo, $driver, $now);
        $pdo->commit();

        foreach ($filesToDeleteOnDisk as $sn) {
            removePdfFile($sn);
        }

        $getStmt = $pdo->prepare('SELECT * FROM contracts WHERE id = ?');
        $getStmt->execute([$id]);
        sendJson([
            'contract' => rowToContract($getStmt->fetch(), getContractFiles($pdo, $id)),
            'changes' => $diff,
            'last_updated' => $meta['last_updated'],
            'version' => $meta['version'],
        ]);
    }

    if ($method === 'DELETE') {
        $id = isset($_GET['id']) ? (int)$_GET['id'] : (int)($body['id'] ?? 0);
        if ($id <= 0) {
            sendJson(['error' => 'ID do contrato inválido.'], 400);
        }
        $oldStmt = $pdo->prepare('SELECT * FROM contracts WHERE id = ?');
        $oldStmt->execute([$id]);
        $oldRow = $oldStmt->fetch();
        if (!$oldRow) {
            sendJson(['error' => 'Contrato não encontrado.'], 404);
        }

        $oldFiles = getContractFiles($pdo, $id);
        $now = nowIso();
        $pdo->beginTransaction();
        recordHistory($pdo, $id, 'DELETE', 'Contrato excluído: ' . $oldRow['fornecedor'], rowToContract($oldRow, $oldFiles), $currentUser, $now);
        $pdo->prepare('DELETE FROM contract_files WHERE contract_id = ?')->execute([$id]);
        $pdo->prepare('DELETE FROM contracts WHERE id = ?')->execute([$id]);
        $meta = touchVersion($pdo, $driver, $now);
        $pdo->commit();

        foreach ($oldFiles as $f) {
            removePdfFile($f['stored_name']);
        }
        removePdfFile($oldRow['pdf_path'] ?? null);

        sendJson([
            'deleted' => true,
            'id' => $id,
            'last_updated' => $meta['last_updated'],
            'version' => $meta['version'],
        ]);
    }

    sendJson(['error' => 'Método HTTP não suportado.'], 405);
} catch (Throwable $e) {
    error_log('[Objetiva Contratos API] ' . $e->getMessage());
    sendJson(['error' => 'Erro interno ao processar a solicitação.'], 500);
}
