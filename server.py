#!/usr/bin/env python3
"""
Servidor local - Controle e Alerta de Contratos (Objetiva Atacadista)
Paridade total com api/contracts.php (Hostinger):
- Autenticação via cookie HttpOnly + hash PBKDF2-HMAC-SHA256 compatível com PHP
- Múltiplos PDFs por contrato (Original + Termos Aditivos/Anexos) em data/uploads/
- Ficha de Resumo Contratual (Versão 2.0 | Governança Administrativa) com suporte multi-motor
  (Google Gemini, Anthropic Claude, OpenAI) e edição manual, usando apenas Python 3 stdlib.
"""

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import smtplib
import socket
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime, timezone, timedelta
from email.message import EmailMessage
from email.parser import BytesParser
from email.policy import default as email_default_policy
from http.cookies import SimpleCookie
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
UPLOADS_DIR = DATA_DIR / "uploads"
DB_PATH = DATA_DIR / "contratos.db"
SEED_PATH = DATA_DIR / "seed_contracts.json"
PROMPT_PATH = DATA_DIR / "prompt_resumo_v2.md"
INTELLIGENCE_DIR = DATA_DIR / "intelligence"
INTELLIGENCE_MANIFEST = INTELLIGENCE_DIR / "manifest.json"
TZ_BRT = timezone(timedelta(hours=-3))

SESSION_COOKIE = "obj_session"
SESSION_TTL_SECONDS = 43200  # 12 horas
PBKDF2_ITERATIONS = 120000
MAX_PDF_BYTES = 20 * 1024 * 1024
MAX_AI_TOTAL_BYTES = 28 * 1024 * 1024
ALLOWED_EMAIL_DOMAIN = "@objetivaatacadista.com.br"
RESET_CODE_TTL_SECONDS = 900  # 15 minutos


def now_iso() -> str:
    return datetime.now(TZ_BRT).isoformat(timespec="seconds")


def get_conn() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


def ensure_column(conn: sqlite3.Connection, table: str, col: str, definition: str) -> None:
    cols = [r["name"] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()]
    if col not in cols:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {definition}")
        conn.commit()


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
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

        CREATE TABLE IF NOT EXISTS password_resets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            code_hash TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            used INTEGER NOT NULL DEFAULT 0,
            attempts INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
            token_hash TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            created_at TEXT NOT NULL
        );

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

        CREATE TABLE IF NOT EXISTS contract_files (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            contract_id INTEGER NOT NULL,
            file_name TEXT NOT NULL,
            stored_name TEXT NOT NULL,
            doc_type TEXT NOT NULL DEFAULT 'Contrato / Anexo',
            uploaded_by TEXT NOT NULL DEFAULT 'Sistema',
            created_at TEXT NOT NULL
        );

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

        CREATE TABLE IF NOT EXISTS app_meta (
            meta_key TEXT PRIMARY KEY,
            meta_value TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_contracts_cc ON contracts(cc);
        CREATE INDEX IF NOT EXISTS idx_contracts_updated ON contracts(updated_at);
        CREATE INDEX IF NOT EXISTS idx_hist_contract ON contract_history(contract_id);
        CREATE INDEX IF NOT EXISTS idx_cf_contract ON contract_files(contract_id);
        CREATE INDEX IF NOT EXISTS idx_sess_exp ON sessions(expires_at);
        """
    )
    ensure_column(conn, "users", "cpf", "TEXT NOT NULL DEFAULT ''")
    ensure_column(conn, "users", "email", "TEXT NOT NULL DEFAULT ''")
    ensure_column(conn, "users", "status", "TEXT NOT NULL DEFAULT 'approved'")
    ensure_column(conn, "contracts", "observacoes", "TEXT NOT NULL DEFAULT ''")
    ensure_column(conn, "contracts", "pdf_name", "TEXT NOT NULL DEFAULT ''")
    ensure_column(conn, "contracts", "pdf_path", "TEXT NOT NULL DEFAULT ''")
    ensure_column(conn, "contracts", "summary_md", "TEXT NOT NULL DEFAULT ''")
    ensure_column(conn, "contracts", "summary_provider", "TEXT NOT NULL DEFAULT ''")
    ensure_column(conn, "contracts", "summary_model", "TEXT NOT NULL DEFAULT ''")
    ensure_column(conn, "contracts", "summary_generated_by", "TEXT NOT NULL DEFAULT ''")
    ensure_column(conn, "contracts", "summary_generated_at", "TEXT NOT NULL DEFAULT ''")
    ensure_column(conn, "contracts", "created_by", "TEXT NOT NULL DEFAULT 'Importação Inicial'")
    ensure_column(conn, "contracts", "updated_by", "TEXT NOT NULL DEFAULT 'Importação Inicial'")
    ensure_column(conn, "contract_history", "user_id", "INTEGER NULL")
    ensure_column(conn, "contract_history", "user_name", "TEXT NOT NULL DEFAULT 'Sistema'")

    # Migra PDFs legados para contract_files
    legacy = conn.execute("SELECT id, pdf_name, pdf_path, updated_by, updated_at FROM contracts WHERE pdf_path IS NOT NULL AND pdf_path != ''").fetchall()
    if legacy:
        with conn:
            for r in legacy:
                exists = conn.execute(
                    "SELECT id FROM contract_files WHERE contract_id = ? AND stored_name = ?",
                    (r["id"], r["pdf_path"]),
                ).fetchone()
                if not exists:
                    conn.execute(
                        "INSERT INTO contract_files (contract_id, file_name, stored_name, doc_type, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                        (
                            r["id"],
                            str(r["pdf_name"] or "contrato.pdf"),
                            str(r["pdf_path"]),
                            "Contrato Original",
                            str(r["updated_by"] or "Sistema"),
                            str(r["updated_at"] or now_iso()),
                        ),
                    )


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    derived = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERATIONS, dklen=32)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt.hex()}${derived.hex()}"


def verify_password(password: str, stored: str) -> bool:
    parts = str(stored or "").split("$")
    if len(parts) != 4 or parts[0] != "pbkdf2_sha256":
        return False
    try:
        iters = int(parts[1])
        salt = bytes.fromhex(parts[2])
        expected = bytes.fromhex(parts[3])
    except ValueError:
        return False
    if iters < 10000:
        return False
    derived = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iters, dklen=len(expected))
    return hmac.compare_digest(expected, derived)


def set_meta(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute(
        "INSERT INTO app_meta (meta_key, meta_value) VALUES (?, ?) "
        "ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value",
        (key, value),
    )


def get_meta(conn: sqlite3.Connection, key: str):
    row = conn.execute("SELECT meta_value FROM app_meta WHERE meta_key = ?", (key,)).fetchone()
    return str(row["meta_value"]) if row else None


def touch_version(conn: sqlite3.Connection, ts: str = None) -> dict:
    now = ts or now_iso()
    ver = f"{int(time.time())}-{secrets.token_hex(3)}"
    set_meta(conn, "last_updated", now)
    set_meta(conn, "version", ver)
    return {"last_updated": now, "version": ver}


def seed_if_needed(conn: sqlite3.Connection) -> None:
    if get_meta(conn, "seeded_v1") == "1":
        return
    count = conn.execute("SELECT COUNT(*) FROM contracts").fetchone()[0]
    if count > 0:
        set_meta(conn, "seeded_v1", "1")
        if not get_meta(conn, "version"):
            touch_version(conn)
        conn.commit()
        return

    if not SEED_PATH.is_file():
        return

    items = json.loads(SEED_PATH.read_text(encoding="utf-8"))
    now = now_iso()
    with conn:
        for item in items:
            conn.execute(
                """
                INSERT INTO contracts (
                    id, status, fornecedor, cod, cnpj, objeto, cc, tipo, plano,
                    mensal, anual, anual_obs, inicio, termino, denuncia, observacoes,
                    pdf_name, pdf_path, summary_md, summary_provider, summary_model,
                    summary_generated_by, summary_generated_at, created_by, updated_by, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', '', '', '', '', 'Importação Inicial', 'Importação Inicial', ?, ?)
                """,
                (
                    int(item["id"]),
                    str(item.get("status") or "ATIVO"),
                    str(item.get("fornecedor") or ""),
                    str(item.get("cod") or "--"),
                    str(item.get("cnpj") or "--"),
                    str(item.get("objeto") or ""),
                    str(item.get("cc") or "ADMINISTRATIVO"),
                    str(item.get("tipo") or "FIXA"),
                    str(item.get("plano") or "Não informado"),
                    float(item["mensal"]) if item.get("mensal") is not None else 0.0,
                    float(item["anual"]) if item.get("anual") is not None else None,
                    str(item.get("anualObs") or ""),
                    str(item.get("inicio") or "Não informado"),
                    str(item.get("termino") or "INDETERMINADO"),
                    str(item.get("denuncia") or "-"),
                    str(item.get("observacoes") or ""),
                    now,
                    now,
                ),
            )
        set_meta(conn, "seeded_v1", "1")
        touch_version(conn, now)


def get_all_files_grouped(conn: sqlite3.Connection) -> dict:
    rows = conn.execute("SELECT id, contract_id, file_name, stored_name, doc_type, uploaded_by, created_at FROM contract_files ORDER BY id ASC").fetchall()
    grouped = {}
    for r in rows:
        safe = Path(str(r["stored_name"])).name
        if not (UPLOADS_DIR / safe).is_file():
            continue
        grouped.setdefault(int(r["contract_id"]), []).append(
            {
                "id": int(r["id"]),
                "file_name": str(r["file_name"]),
                "stored_name": safe,
                "doc_type": str(r["doc_type"]),
                "uploaded_by": str(r["uploaded_by"]),
                "created_at": str(r["created_at"]),
            }
        )
    return grouped


def get_contract_files(conn: sqlite3.Connection, contract_id: int) -> list:
    rows = conn.execute(
        "SELECT id, contract_id, file_name, stored_name, doc_type, uploaded_by, created_at FROM contract_files WHERE contract_id = ? ORDER BY id ASC",
        (contract_id,),
    ).fetchall()
    out = []
    for r in rows:
        safe = Path(str(r["stored_name"])).name
        if not (UPLOADS_DIR / safe).is_file():
            continue
        out.append(
            {
                "id": int(r["id"]),
                "file_name": str(r["file_name"]),
                "stored_name": safe,
                "doc_type": str(r["doc_type"]),
                "uploaded_by": str(r["uploaded_by"]),
                "created_at": str(r["created_at"]),
            }
        )
    return out


def row_to_contract(row: sqlite3.Row, files=None) -> dict:
    files = files or []
    public_files = [
        {
            "id": int(f["id"]),
            "file_name": str(f["file_name"]),
            "doc_type": str(f["doc_type"]),
            "uploaded_by": str(f["uploaded_by"]),
            "created_at": str(f["created_at"]),
        }
        for f in files
    ]
    summary_md = str(row["summary_md"] or "")
    return {
        "id": int(row["id"]),
        "status": str(row["status"]),
        "fornecedor": str(row["fornecedor"]),
        "cod": str(row["cod"]),
        "cnpj": str(row["cnpj"]),
        "objeto": str(row["objeto"]),
        "cc": str(row["cc"]),
        "tipo": str(row["tipo"]),
        "plano": str(row["plano"]),
        "mensal": float(row["mensal"]),
        "anual": None if row["anual"] is None else float(row["anual"]),
        "anualObs": str(row["anual_obs"]),
        "inicio": str(row["inicio"]),
        "termino": str(row["termino"]),
        "denuncia": str(row["denuncia"]),
        "observacoes": str(row["observacoes"] or ""),
        "files": public_files,
        "pdf_name": public_files[0]["file_name"] if public_files else "",
        "has_pdf": len(public_files) > 0,
        "has_summary": bool(summary_md.strip()),
        "summary_provider": str(row["summary_provider"] or ""),
        "summary_model": str(row["summary_model"] or ""),
        "summary_generated_by": str(row["summary_generated_by"] or ""),
        "summary_generated_at": str(row["summary_generated_at"] or ""),
        "created_by": str(row["created_by"] or "Importação Inicial"),
        "updated_by": str(row["updated_by"] or "Importação Inicial"),
        "created_at": str(row["created_at"]),
        "updated_at": str(row["updated_at"]),
    }


def sanitize_text(val, fallback: str = "", max_len: int = 500) -> str:
    s = "" if val is None else str(val).strip()
    return s[:max_len] if s else fallback


def normalize_cpf(raw: str) -> str:
    return re.sub(r"\D+", "", str(raw or ""))


def is_valid_cpf(cpf: str) -> bool:
    d = normalize_cpf(cpf)
    if len(d) != 11 or d == d[0] * 11:
        return False
    for t in (9, 10):
        total = sum(int(d[c]) * ((t + 1) - c) for c in range(t))
        digit = ((10 * total) % 11) % 10
        if int(d[t]) != digit:
            return False
    return True


def format_cpf(cpf: str) -> str:
    d = normalize_cpf(cpf)
    if len(d) != 11:
        return str(cpf or "")
    return f"{d[:3]}.{d[3:6]}.{d[6:9]}-{d[9:]}"


def normalize_corp_email(raw: str) -> str:
    return str(raw or "").strip().lower()


def is_valid_corp_email(email: str) -> bool:
    e = normalize_corp_email(email)
    return bool(re.match(r"^[a-z0-9._%+-]+@objetivaatacadista\.com\.br$", e))


def send_recovery_email(to_email: str, user_name: str, code: str) -> dict:
    subject = "Código de Recuperação de Senha — Objetiva Contratos"
    body = (
        f"Olá, {user_name}!\n\n"
        "Recebemos uma solicitação de recuperação de senha no Painel de Controle de Contratos da Objetiva Atacadista.\n\n"
        f"Seu código de verificação é: {code}\n"
        "Este código é válido por 15 minutos e pode ser utilizado apenas uma vez.\n\n"
        "Se você não solicitou esta alteração, ignore este e-mail.\n\n"
        "Governança Administrativa · Objetiva Atacadista da Construção"
    )
    smtp_host = (os.environ.get("SMTP_HOST") or "").strip()
    smtp_port = int(os.environ.get("SMTP_PORT") or "587")
    smtp_user = (os.environ.get("SMTP_USER") or "").strip()
    smtp_pass = (os.environ.get("SMTP_PASS") or "").strip()
    from_email = (os.environ.get("SMTP_FROM") or smtp_user or "noreply@objetivaatacadista.com.br").strip()

    if smtp_host and smtp_user and smtp_pass:
        try:
            msg = EmailMessage()
            msg["Subject"] = subject
            msg["From"] = f"Objetiva Contratos <{from_email}>"
            msg["To"] = to_email
            msg.set_content(body)
            if smtp_port == 465:
                with smtplib.SMTP_SSL(smtp_host, smtp_port, timeout=12) as srv:
                    srv.login(smtp_user, smtp_pass)
                    srv.send_message(msg)
            else:
                with smtplib.SMTP(smtp_host, smtp_port, timeout=12) as srv:
                    srv.starttls()
                    srv.login(smtp_user, smtp_pass)
                    srv.send_message(msg)
            return {"sent": True, "method": "smtp"}
        except Exception as exc:
            sys.stderr.write(f"[SMTP ERROR] {exc}\n")

    sys.stdout.write(f"[RECUPERAÇÃO DE SENHA] E-mail: {to_email} | Código (15 min): {code}\n")
    sys.stdout.flush()
    return {"sent": False, "method": "console-log"}


def get_pending_users_count(conn: sqlite3.Connection) -> int:
    return int(conn.execute("SELECT COUNT(*) FROM users WHERE status = 'pending'").fetchone()[0])


def sanitize_username(u: str) -> str:
    return re.sub(r"[^a-z0-9._-]", "", str(u or "").strip().lower())


def parse_nullable_float(val):
    if val is None or val == "":
        return None
    if isinstance(val, (int, float)):
        return round(float(val), 2)
    clean = str(val).replace("R$", "").replace(" ", "")
    if "," in clean and "." in clean:
        clean = clean.replace(".", "").replace(",", ".")
    elif "," in clean:
        clean = clean.replace(",", ".")
    try:
        return round(float(clean), 2)
    except ValueError:
        return None


def validate_payload(data: dict):
    fornecedor = sanitize_text(data.get("fornecedor"), "", 255)
    objeto = sanitize_text(data.get("objeto"), "", 1000)
    cc = sanitize_text(data.get("cc"), "", 120)

    if not fornecedor:
        return None, "O campo Fornecedor é obrigatório."
    if not objeto:
        return None, "O campo Objeto do Contrato é obrigatório."
    if not cc:
        return None, "O campo Centro de Custo é obrigatório."

    mensal = parse_nullable_float(data.get("mensal", 0))
    if mensal is None or mensal < 0:
        mensal = 0.0
    anual = parse_nullable_float(data.get("anual"))
    if anual is not None and anual < 0:
        anual = 0.0

    return {
        "status": sanitize_text(data.get("status"), "ATIVO", 120),
        "fornecedor": fornecedor,
        "cod": sanitize_text(data.get("cod"), "--", 60),
        "cnpj": sanitize_text(data.get("cnpj"), "--", 60),
        "objeto": objeto,
        "cc": cc,
        "tipo": sanitize_text(data.get("tipo"), "FIXA", 80),
        "plano": sanitize_text(data.get("plano"), "Não informado", 255),
        "mensal": mensal,
        "anual": anual,
        "anual_obs": sanitize_text(data.get("anualObs", data.get("anual_obs")), "", 255),
        "inicio": sanitize_text(data.get("inicio"), "Não informado", 60),
        "termino": sanitize_text(data.get("termino"), "INDETERMINADO", 60),
        "denuncia": sanitize_text(data.get("denuncia"), "-", 60),
        "observacoes": sanitize_text(data.get("observacoes"), "", 2000),
    }, None


def save_uploaded_pdfs(conn: sqlite3.Connection, contract_id: int, pdf_list: list, doc_type: str, uploaded_by: str, ts: str) -> list:
    saved = []
    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    for pf in pdf_list:
        content = pf.get("content") or b""
        if not content:
            continue
        if len(content) > MAX_PDF_BYTES:
            raise ValueError("Cada arquivo PDF deve ter no máximo 20 MB.")
        orig_name = Path(pf.get("filename") or "contrato.pdf").name
        orig_name = re.sub(r"[^\w\s.\-()áéíóúâêîôûãõçÁÉÍÓÚÂÊÎÔÛÃÕÇ]", "_", orig_name) or "contrato.pdf"
        if not orig_name.lower().endswith(".pdf"):
            raise ValueError(f"Apenas arquivos PDF (.pdf) são permitidos ({orig_name}).")
        if not content.startswith(b"%PDF-"):
            raise ValueError(f"O arquivo '{orig_name}' não possui assinatura válida de documento PDF.")

        stored_name = f"contrato_{contract_id}_{datetime.now(TZ_BRT).strftime('%Y%m%d%H%M%S')}_{secrets.token_hex(4)}.pdf"
        (UPLOADS_DIR / stored_name).write_bytes(content)
        cur = conn.execute(
            "INSERT INTO contract_files (contract_id, file_name, stored_name, doc_type, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (contract_id, orig_name, stored_name, doc_type, uploaded_by, ts),
        )
        saved.append({"id": cur.lastrowid, "file_name": orig_name, "stored_name": stored_name})
    return saved


def sync_legacy_pdf_columns(conn: sqlite3.Connection, contract_id: int) -> None:
    files = get_contract_files(conn, contract_id)
    first_name = files[0]["file_name"] if files else ""
    first_path = files[0]["stored_name"] if files else ""
    conn.execute("UPDATE contracts SET pdf_name = ?, pdf_path = ? WHERE id = ?", (first_name, first_path, contract_id))


def remove_pdf_file(stored_name: str) -> None:
    if not stored_name:
        return
    p = UPLOADS_DIR / Path(stored_name).name
    if p.is_file():
        try:
            p.unlink()
        except OSError:
            pass


def record_history(conn: sqlite3.Connection, contract_id: int, action: str, summary: str, changes, user: dict, ts: str) -> None:
    conn.execute(
        "INSERT INTO contract_history (contract_id, action, summary, changes_json, user_id, user_name, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        (
            contract_id,
            action,
            summary,
            json.dumps(changes, ensure_ascii=False),
            user.get("id") if user else None,
            user.get("name", "Sistema") if user else "Sistema",
            ts,
        ),
    )


# ==================== MULTI-MOTOR IA (GEMINI / CLAUDE / OPENAI) ====================
def mask_api_key(key) -> str:
    if not key or len(key) < 6:
        return ""
    return "••••••" + key[-4:]


def resolve_provider_key(conn: sqlite3.Connection, provider: str) -> dict:
    env_map = {"gemini": "GEMINI_API_KEY", "claude": "ANTHROPIC_API_KEY", "openai": "OPENAI_API_KEY"}
    meta_map = {"gemini": "ai_key_gemini", "claude": "ai_key_claude", "openai": "ai_key_openai"}
    env_val = (os.environ.get(env_map.get(provider, "")) or "").strip()
    if env_val:
        return {"key": env_val, "source": "env"}
    db_val = (get_meta(conn, meta_map.get(provider, "")) or "").strip()
    if db_val:
        return {"key": db_val, "source": "db"}
    return {"key": None, "source": "none"}


def default_model_for(provider: str) -> str:
    if provider == "claude":
        return os.environ.get("ANTHROPIC_MODEL") or "claude-sonnet-4-20250514"
    if provider == "openai":
        return os.environ.get("OPENAI_MODEL") or "gpt-4.1"
    return os.environ.get("GEMINI_MODEL") or "gemini-2.5-flash"


def load_intelligence_config(conn: sqlite3.Connection) -> dict:
    """Loads permanent, versioned Contract Intelligence configuration from data/intelligence/manifest.json."""
    fallback_prompt = (
        PROMPT_PATH.read_text(encoding="utf-8")
        if PROMPT_PATH.is_file()
        else "Atue como especialista em Gestão, Análise e Governança Contratual e produza uma FICHA DE RESUMO CONTRATUAL completa."
    )
    versions = []
    manifest_active = "2.0.0"
    if INTELLIGENCE_MANIFEST.is_file():
        try:
            manifest = json.loads(INTELLIGENCE_MANIFEST.read_text(encoding="utf-8"))
            versions = manifest.get("versions") or []
            manifest_active = str(manifest.get("active_version") or "2.1.0")
        except Exception:
            versions = []

    saved_ver = (get_meta(conn, "ai_prompt_version") or "").strip()
    valid_versions = {str(v.get("version")): v for v in versions if isinstance(v, dict) and v.get("version")}
    chosen_ver = saved_ver if saved_ver in valid_versions else (manifest_active if manifest_active in valid_versions else (next(iter(valid_versions.keys()), "2.0.0")))
    chosen = valid_versions.get(chosen_ver)

    if chosen:
        sys_file = INTELLIGENCE_DIR / Path(str(chosen.get("system_prompt_file") or "")).name
        sys_prompt = sys_file.read_text(encoding="utf-8") if sys_file.is_file() else fallback_prompt
        ref_name = chosen.get("reference_template_file")
        has_ref = False
        if ref_name:
            ref_file = INTELLIGENCE_DIR / Path(str(ref_name)).name
            if ref_file.is_file():
                ref_md = ref_file.read_text(encoding="utf-8").strip()
                has_ref = True
                sys_prompt = (
                    f"{sys_prompt.rstrip()}\n\n"
                    f"---\n\n"
                    f"## 10. MODELO-PADRÃO DE REFERÊNCIA OBRIGATÓRIO (VERSÃO {chosen_ver})\n\n"
                    f"Siga RIGOROSAMENTE o padrão visual, a hierarquia de títulos, as tabelas Markdown, o estilo de **Referência:** ao final de cada seção, o tom executivo de Governança Administrativa e o bloco **OBSERVAÇÃO FINAL** / **Data da análise** / **Área responsável: Governança Administrativa** demonstrados no modelo-padrão abaixo.\n\n"
                    f"**REGRA CRÍTICA ANTI-CONTAMINAÇÃO:** O exemplo abaixo serve EXCLUSIVAMENTE como modelo de estrutura, profundidade e formatação. JAMAIS copie dados, CNPJs, datas, valores, nomes ou cláusulas da DCI para contratos de outros fornecedores. Extraia 100% dos fatos exclusivamente dos documentos PDF anexados ao contrato analisado.\n\n"
                    f"```markdown\n{ref_md}\n```\n"
                )
        return {
            "active_version": chosen_ver,
            "active_label": str(chosen.get("label") or f"v{chosen_ver}"),
            "changelog": str(chosen.get("changelog") or ""),
            "has_reference_template": has_ref,
            "system_prompt": sys_prompt,
            "versions": [
                {
                    "version": str(v.get("version")),
                    "released_at": str(v.get("released_at") or ""),
                    "label": str(v.get("label") or f"v{v.get('version')}"),
                    "changelog": str(v.get("changelog") or ""),
                    "has_reference_template": bool(v.get("reference_template_file")),
                }
                for v in versions
                if isinstance(v, dict) and v.get("version")
            ],
        }

    return {
        "active_version": "2.0.0",
        "active_label": "v2.0.0 — Diretrizes Base",
        "changelog": "",
        "has_reference_template": False,
        "system_prompt": fallback_prompt,
        "versions": [
            {
                "version": "2.0.0",
                "released_at": "2026-12-17",
                "label": "v2.0.0 — Diretrizes Base",
                "changelog": "",
                "has_reference_template": False,
            }
        ],
    }


def get_ai_status(conn: sqlite3.Connection) -> dict:
    selected = (get_meta(conn, "ai_provider") or os.environ.get("AI_PROVIDER") or "").strip().lower()
    providers = ["gemini", "claude", "openai"]
    info = {}
    for p in providers:
        res = resolve_provider_key(conn, p)
        model = (get_meta(conn, f"ai_model_{p}") or "").strip() or default_model_for(p)
        info[p] = {
            "configured": res["key"] is not None,
            "source": res["source"],
            "masked": mask_api_key(res["key"]),
            "model": model,
        }
    if selected not in providers or not info[selected]["configured"]:
        selected = "gemini"
        for p in providers:
            if info[p]["configured"]:
                selected = p
                break
    intel = load_intelligence_config(conn)
    return {
        "active_provider": selected,
        "active_model": info[selected]["model"],
        "ai_ready": info[selected]["configured"],
        "providers": info,
        "intelligence": {
            "active_version": intel["active_version"],
            "active_label": intel["active_label"],
            "changelog": intel["changelog"],
            "has_reference_template": intel["has_reference_template"],
            "versions": intel["versions"],
        },
    }


def build_summary_prompts(conn: sqlite3.Connection, contract: sqlite3.Row, files: list):
    intel = load_intelligence_config(conn)
    system_prompt = intel["system_prompt"]
    files_txt = "\n".join(f"{i+1}. {f['file_name']} ({f['doc_type']})" for i, f in enumerate(files))
    today_br = datetime.now(TZ_BRT).strftime("%d/%m/%Y")
    mensal_fmt = f"{float(contract['mensal']):,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")
    user_prompt = (
        f"Data da análise: {today_br}\n"
        f"Versão do Módulo de Inteligência Contratual: v{intel['active_version']}\n\n"
        f"Dados cadastrados atualmente no painel da Objetiva Atacadista (use apenas como conferência cruzada; prevalece o texto expresso nos PDFs anexados — sinalize divergências!):\n"
        f"- Fornecedor: {contract['fornecedor']} (CNPJ/CPF: {contract['cnpj']})\n"
        f"- Objeto cadastrado: {contract['objeto']}\n"
        f"- Centro de Custo: {contract['cc']} | Status: {contract['status']}\n"
        f"- Valor Mensal cadastrado: R$ {mensal_fmt}\n"
        f"- Vigência cadastrada: {contract['inicio']} até {contract['termino']} | Prazo Denúncia: {contract['denuncia']}\n\n"
        f"Documentos PDF anexados para leitura integral:\n{files_txt}\n\n"
        'Elabore agora a **FICHA DE RESUMO CONTRATUAL** seguindo RIGOROSAMENTE o modelo-padrão versionado, todas as 13 seções, diretrizes, tabelas Markdown, linha de **Referência:** por seção, bloco **OBSERVAÇÃO FINAL** e expressões obrigatórias ("INFORMAÇÃO NÃO LOCALIZADA" e "NECESSITA DE CONFIRMAÇÃO").'
    )
    return system_prompt, user_prompt, intel["active_version"]


def http_post_json(url: str, headers: dict, payload: dict, timeout_sec: int = 120):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as he:
        return he.code, he.read().decode("utf-8", errors="replace")


def call_ai_for_summary(conn: sqlite3.Connection, contract: sqlite3.Row, files: list):
    status = get_ai_status(conn)
    if not status["ai_ready"]:
        return None, ("Nenhum motor de IA está configurado ainda. Configure sua chave (Gemini, Claude ou OpenAI) em 'Configurar IA' ou use a edição manual.", 400)

    provider = status["active_provider"]
    model = status["active_model"]
    api_key = resolve_provider_key(conn, provider)["key"]

    total_bytes = 0
    encoded_docs = []
    for f in files:
        full_path = UPLOADS_DIR / Path(f["stored_name"]).name
        if not full_path.is_file():
            continue
        raw = full_path.read_bytes()
        total_bytes += len(raw)
        if total_bytes > MAX_AI_TOTAL_BYTES:
            return None, ("Os PDFs anexados somam mais de 28 MB. Compacte ou remova arquivos redundantes antes de analisar.", 422)
        encoded_docs.append({"file_name": f["file_name"], "b64": base64.b64encode(raw).decode("ascii")})

    if not encoded_docs:
        return None, ("Anexe pelo menos um arquivo PDF ao contrato antes de gerar o resumo com IA.", 422)

    system_prompt, user_prompt, prompt_ver = build_summary_prompts(conn, contract, files)
    model_tag = f"{model} · prompt v{prompt_ver}"

    if provider == "gemini":
        parts = [{"inline_data": {"mime_type": "application/pdf", "data": d["b64"]}} for d in encoded_docs]
        parts.append({"text": user_prompt})
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{urllib.parse.quote(model)}:generateContent?key={urllib.parse.quote(api_key)}"
        payload = {
            "system_instruction": {"parts": [{"text": system_prompt}]},
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": {"temperature": 0.15, "maxOutputTokens": 8192},
        }
        code, raw = http_post_json(url, {"Content-Type": "application/json"}, payload)
        decoded = json.loads(raw) if raw.strip().startswith("{") else {}
        if code < 200 or code >= 300:
            msg = decoded.get("error", {}).get("message") or f"Erro HTTP {code} na API do Gemini."
            return None, (f"Erro ao consultar Gemini: {msg}", 502)
        text = "".join(p.get("text", "") for p in decoded.get("candidates", [{}])[0].get("content", {}).get("parts", []))
        if not text.strip():
            return None, ("O Gemini retornou uma resposta vazia.", 502)
        return {"summary_md": text.strip(), "provider": "gemini", "model": model_tag}, None

    if provider == "claude":
        content = [
            {"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": d["b64"]}}
            for d in encoded_docs
        ]
        content.append({"type": "text", "text": user_prompt})
        payload = {
            "model": model,
            "max_tokens": 8192,
            "temperature": 0.15,
            "system": system_prompt,
            "messages": [{"role": "user", "content": content}],
        }
        headers = {
            "Content-Type": "application/json",
            "x-api-key": api_key,
            "anthropic-version": "2023-06-01",
        }
        code, raw = http_post_json("https://api.anthropic.com/v1/messages", headers, payload)
        decoded = json.loads(raw) if raw.strip().startswith("{") else {}
        if code < 200 or code >= 300:
            msg = decoded.get("error", {}).get("message") or f"Erro HTTP {code} na API do Claude."
            return None, (f"Erro ao consultar Claude: {msg}", 502)
        text = "".join(b.get("text", "") for b in decoded.get("content", []) if b.get("type") == "text")
        if not text.strip():
            return None, ("O Claude retornou uma resposta vazia.", 502)
        return {"summary_md": text.strip(), "provider": "claude", "model": model_tag}, None

    # OpenAI Responses API
    input_content = [
        {"type": "input_file", "filename": d["file_name"], "file_data": f"data:application/pdf;base64,{d['b64']}"}
        for d in encoded_docs
    ]
    input_content.append({"type": "input_text", "text": user_prompt})
    payload = {
        "model": model,
        "instructions": system_prompt,
        "input": [{"role": "user", "content": input_content}],
        "temperature": 0.15,
    }
    headers = {"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"}
    code, raw = http_post_json("https://api.openai.com/v1/responses", headers, payload)
    decoded = json.loads(raw) if raw.strip().startswith("{") else {}
    if code < 200 or code >= 300:
        msg = decoded.get("error", {}).get("message") or f"Erro HTTP {code} na API da OpenAI."
        return None, (f"Erro ao consultar OpenAI: {msg}", 502)
    text = str(decoded.get("output_text") or "")
    if not text:
        for o in decoded.get("output", []):
            for c in o.get("content", []):
                if "text" in c:
                    text += str(c["text"])
    if not text.strip():
        return None, ("A OpenAI retornou uma resposta vazia.", 502)
    return {"summary_md": text.strip(), "provider": "openai", "model": model_tag}, None


class ContratosHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(BASE_DIR), **kwargs)

    def log_message(self, format_str, *args):
        sys.stdout.write("[%s] %s\n" % (datetime.now(TZ_BRT).strftime("%H:%M:%S"), format_str % args))
        sys.stdout.flush()

    def send_json(self, payload: dict, status: int = 200, extra_headers=None) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        if extra_headers:
            for k, v in extra_headers:
                self.send_header(k, v)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def get_session_token(self) -> str:
        raw_cookie = self.headers.get("Cookie", "")
        if not raw_cookie:
            return ""
        c = SimpleCookie()
        try:
            c.load(raw_cookie)
        except Exception:
            return ""
        morsel = c.get(SESSION_COOKIE)
        return morsel.value if morsel else ""

    def build_session_cookie_header(self, token: str, clear: bool = False):
        if clear:
            return ("Set-Cookie", f"{SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")
        return ("Set-Cookie", f"{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL_SECONDS}")

    def create_session(self, conn: sqlite3.Connection, user_id: int):
        token = secrets.token_hex(32)
        token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        expires_at = int(time.time()) + SESSION_TTL_SECONDS
        now = now_iso()
        with conn:
            conn.execute("DELETE FROM sessions WHERE expires_at < ?", (int(time.time()),))
            conn.execute(
                "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
                (token_hash, user_id, expires_at, now),
            )
        return self.build_session_cookie_header(token, clear=False)

    def get_current_user(self, conn: sqlite3.Connection):
        token = self.get_session_token()
        if len(token) < 32:
            return None
        token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        row = conn.execute(
            """
            SELECT u.id, u.name, u.username, u.cpf, u.email, u.role, u.status, u.active, s.expires_at
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ?
            """,
            (token_hash,),
        ).fetchone()
        if not row:
            return None
        if int(row["expires_at"]) < int(time.time()) or int(row["active"]) != 1 or str(row["status"] or "approved") != "approved":
            with conn:
                conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))
            return None
        return {
            "id": int(row["id"]),
            "name": str(row["name"]),
            "username": str(row["username"]),
            "cpf": format_cpf(str(row["cpf"] or row["username"])),
            "email": str(row["email"] or ""),
            "role": str(row["role"]),
        }

    def read_request_data(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}, []
        if length > 55 * 1024 * 1024:
            return None, [{"_error": "Requisição excede o tamanho máximo permitido."}]

        raw = self.rfile.read(length)
        content_type = self.headers.get("Content-Type", "")

        if "multipart/form-data" in content_type.lower():
            header_bytes = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8")
            msg = BytesParser(policy=email_default_policy).parsebytes(header_bytes + raw)
            fields = {}
            pdf_files = []
            if msg.is_multipart():
                for part in msg.iter_parts():
                    name = part.get_param("name", header="content-disposition")
                    if not name:
                        continue
                    filename = part.get_filename()
                    payload = part.get_payload(decode=True) or b""
                    if filename is not None:
                        if name in ("pdf_file", "pdf_files", "pdf_files[]") and payload:
                            pdf_files.append({"filename": filename, "content": payload})
                    else:
                        fields[name] = payload.decode("utf-8", errors="replace")
            return fields, pdf_files

        try:
            data = json.loads(raw.decode("utf-8"))
            return (data if isinstance(data, dict) else {}), []
        except Exception:
            return {}, []

    def is_api_request(self) -> bool:
        return urlparse(self.path).path in ("/api/contracts.php", "/api/contracts")

    def is_blocked_path(self) -> bool:
        path = urlparse(self.path).path.lower()
        return path.startswith("/data/") or path.endswith(".db") or path.endswith(".py") or path.endswith(".bat")

    def do_GET(self):
        if self.is_blocked_path():
            self.send_error(403, "Acesso negado")
            return
        if self.is_api_request():
            self.handle_api("GET")
            return
        super().do_GET()

    def do_POST(self):
        if self.is_api_request():
            self.handle_api("POST")
            return
        self.send_error(404)

    def do_PUT(self):
        if self.is_api_request():
            self.handle_api("PUT")
            return
        self.send_error(404)

    def do_DELETE(self):
        if self.is_api_request():
            self.handle_api("DELETE")
            return
        self.send_error(404)

    def handle_api(self, method: str):
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        body, pdf_files = ({}, [])
        if method in ("POST", "PUT", "DELETE"):
            body, pdf_files = self.read_request_data()
            if body is None:
                self.send_json({"error": pdf_files[0].get("_error", "Payload muito grande.")}, 413)
                return

        if method == "POST" and "_method" in body:
            override = str(body["_method"]).upper()
            if override in ("PUT", "DELETE"):
                method = override

        conn = get_conn()
        try:
            ensure_schema(conn)
            seed_if_needed(conn)

            # ==================== AUTENTICAÇÃO ====================
            if "auth" in qs:
                auth_action = qs["auth"][0]
                user_count = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]

                if auth_action == "me" and method == "GET":
                    user = self.get_current_user(conn)
                    self.send_json(
                        {
                            "authenticated": user is not None,
                            "needs_setup": user_count == 0,
                            "user": user,
                            "pending_users_count": get_pending_users_count(conn) if (user and user["role"] == "admin") else 0,
                            "storage": "sqlite-local",
                        }
                    )
                    return

                if auth_action == "setup" and method == "POST":
                    if user_count > 0:
                        self.send_json({"error": "O administrador inicial já foi configurado. Faça login pelo CPF."}, 409)
                        return
                    name = sanitize_text(body.get("name"), "", 120)
                    cpf = normalize_cpf(body.get("cpf") or body.get("username") or "")
                    email = normalize_corp_email(body.get("email") or "")
                    password = str(body.get("password") or "")
                    if not name:
                        self.send_json({"error": "Informe seu nome completo."}, 422)
                        return
                    if not is_valid_cpf(cpf):
                        self.send_json({"error": "Informe um CPF válido (11 dígitos)."}, 422)
                        return
                    if not is_valid_corp_email(email):
                        self.send_json({"error": "Informe um e-mail corporativo válido do domínio @objetivaatacadista.com.br."}, 422)
                        return
                    if len(password) < 6:
                        self.send_json({"error": "A senha deve ter pelo menos 6 caracteres."}, 422)
                        return
                    now = now_iso()
                    with conn:
                        cur = conn.execute(
                            "INSERT INTO users (name, username, cpf, email, password_hash, role, status, active, created_at, updated_at) "
                            "VALUES (?, ?, ?, ?, ?, 'admin', 'approved', 1, ?, ?)",
                            (name, cpf, cpf, email, hash_password(password), now, now),
                        )
                        uid = cur.lastrowid
                    cookie_hdr = self.create_session(conn, uid)
                    self.send_json(
                        {
                            "authenticated": True,
                            "user": {"id": uid, "name": name, "username": cpf, "cpf": format_cpf(cpf), "email": email, "role": "admin"},
                            "pending_users_count": 0,
                        },
                        201,
                        [cookie_hdr],
                    )
                    return

                if auth_action == "register" and method == "POST":
                    if user_count == 0:
                        self.send_json({"error": "Configure primeiro a conta Administradora inicial."}, 409)
                        return
                    name = sanitize_text(body.get("name"), "", 120)
                    cpf = normalize_cpf(body.get("cpf") or "")
                    email = normalize_corp_email(body.get("email") or "")
                    password = str(body.get("password") or "")
                    if not name:
                        self.send_json({"error": "Informe seu nome completo."}, 422)
                        return
                    if not is_valid_cpf(cpf):
                        self.send_json({"error": "Informe um CPF válido (11 dígitos)."}, 422)
                        return
                    if not is_valid_corp_email(email):
                        self.send_json({"error": "Apenas e-mails corporativos @objetivaatacadista.com.br são permitidos."}, 422)
                        return
                    if len(password) < 6:
                        self.send_json({"error": "A senha deve ter pelo menos 6 caracteres."}, 422)
                        return
                    exists = conn.execute(
                        "SELECT id, status FROM users WHERE cpf = ? OR username = ? OR LOWER(email) = ?",
                        (cpf, cpf, email),
                    ).fetchone()
                    if exists:
                        if str(exists["status"]) == "pending":
                            self.send_json({"error": "Já existe uma solicitação pendente para este CPF/e-mail. Aguarde a liberação do Administrador."}, 409)
                            return
                        self.send_json({"error": "Este CPF ou e-mail já está cadastrado no painel."}, 409)
                        return
                    now = now_iso()
                    with conn:
                        conn.execute(
                            "INSERT INTO users (name, username, cpf, email, password_hash, role, status, active, created_at, updated_at) "
                            "VALUES (?, ?, ?, ?, ?, 'editor', 'pending', 0, ?, ?)",
                            (name, cpf, cpf, email, hash_password(password), now, now),
                        )
                    self.send_json(
                        {"ok": True, "pending": True, "message": "Solicitação enviada com sucesso! Aguarde o Administrador liberar o seu acesso."},
                        201,
                    )
                    return

                if auth_action == "login" and method == "POST":
                    cpf = normalize_cpf(body.get("cpf") or body.get("username") or "")
                    password = str(body.get("password") or "")
                    if not cpf:
                        self.send_json({"error": "Informe seu CPF para entrar."}, 422)
                        return
                    row = conn.execute("SELECT * FROM users WHERE cpf = ? OR username = ? LIMIT 1", (cpf, cpf)).fetchone()
                    if not row or not verify_password(password, row["password_hash"]):
                        self.send_json({"error": "CPF ou senha inválidos."}, 401)
                        return
                    u_status = str(row["status"] or "approved")
                    if u_status == "pending":
                        self.send_json({"error": "Seu acesso ainda está aguardando liberação pelo Administrador."}, 403)
                        return
                    if u_status == "rejected":
                        self.send_json({"error": "Sua solicitação de acesso não foi aprovada. Procure o Administrador."}, 403)
                        return
                    if int(row["active"]) != 1 or u_status != "approved":
                        self.send_json({"error": "Seu acesso está desativado. Procure o Administrador."}, 403)
                        return
                    cookie_hdr = self.create_session(conn, int(row["id"]))
                    self.send_json(
                        {
                            "authenticated": True,
                            "user": {
                                "id": int(row["id"]),
                                "name": str(row["name"]),
                                "username": str(row["username"]),
                                "cpf": format_cpf(str(row["cpf"] or row["username"])),
                                "email": str(row["email"] or ""),
                                "role": str(row["role"]),
                            },
                            "pending_users_count": get_pending_users_count(conn) if row["role"] == "admin" else 0,
                        },
                        200,
                        [cookie_hdr],
                    )
                    return

                if auth_action == "forgot_password" and method == "POST":
                    cpf = normalize_cpf(body.get("cpf") or "")
                    email = normalize_corp_email(body.get("email") or "")
                    if not is_valid_cpf(cpf):
                        self.send_json({"error": "Informe um CPF válido."}, 422)
                        return
                    if not is_valid_corp_email(email):
                        self.send_json({"error": "Informe seu e-mail corporativo @objetivaatacadista.com.br."}, 422)
                        return
                    row = conn.execute(
                        "SELECT id, name, email, status, active FROM users WHERE (cpf = ? OR username = ?) AND LOWER(email) = ? LIMIT 1",
                        (cpf, cpf, email),
                    ).fetchone()
                    mail_info = {"sent": True, "method": "none"}
                    if row and int(row["active"]) == 1 and str(row["status"] or "approved") == "approved":
                        code = f"{secrets.randbelow(1000000):06d}"
                        code_hash = hashlib.sha256(code.encode("utf-8")).hexdigest()
                        expires_at = int(time.time()) + RESET_CODE_TTL_SECONDS
                        now = now_iso()
                        with conn:
                            conn.execute("DELETE FROM password_resets WHERE user_id = ? OR expires_at < ?", (row["id"], int(time.time())))
                            conn.execute(
                                "INSERT INTO password_resets (user_id, code_hash, expires_at, used, attempts, created_at) VALUES (?, ?, ?, 0, 0, ?)",
                                (row["id"], code_hash, expires_at, now),
                            )
                        mail_info = send_recovery_email(str(row["email"]), str(row["name"]), code)
                    msg = (
                        "Se o CPF e o e-mail @objetivaatacadista.com.br corresponderem a uma conta ativa, enviamos um código de 6 dígitos válido por 15 minutos."
                        if mail_info["sent"]
                        else "Código gerado, porém este servidor local está sem SMTP configurado para envio automático. Peça a redefinição ao Administrador ou configure SMTP na Hostinger."
                    )
                    self.send_json({"ok": True, "email_dispatched": mail_info["sent"], "message": msg})
                    return

                if auth_action == "reset_password" and method == "POST":
                    cpf = normalize_cpf(body.get("cpf") or "")
                    code = re.sub(r"\D+", "", str(body.get("code") or ""))
                    next_pass = str(body.get("new_password") or "")
                    if not is_valid_cpf(cpf) or len(code) != 6:
                        self.send_json({"error": "Informe um CPF válido e o código de 6 dígitos recebido no e-mail."}, 422)
                        return
                    if len(next_pass) < 6:
                        self.send_json({"error": "A nova senha deve ter pelo menos 6 caracteres."}, 422)
                        return
                    u_row = conn.execute("SELECT id FROM users WHERE cpf = ? OR username = ? LIMIT 1", (cpf, cpf)).fetchone()
                    if not u_row:
                        self.send_json({"error": "Código inválido ou expirado."}, 400)
                        return
                    uid = int(u_row["id"])
                    r_row = conn.execute("SELECT * FROM password_resets WHERE user_id = ? AND used = 0 ORDER BY id DESC LIMIT 1", (uid,)).fetchone()
                    if not r_row or int(r_row["expires_at"]) < int(time.time()) or int(r_row["attempts"]) >= 5:
                        self.send_json({"error": "Código expirado ou bloqueado por excesso de tentativas. Solicite um novo código."}, 400)
                        return
                    if not hmac.compare_digest(str(r_row["code_hash"]), hashlib.sha256(code.encode("utf-8")).hexdigest()):
                        with conn:
                            conn.execute("UPDATE password_resets SET attempts = attempts + 1 WHERE id = ?", (r_row["id"],))
                        self.send_json({"error": "Código de verificação incorreto."}, 400)
                        return
                    now = now_iso()
                    with conn:
                        conn.execute("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", (hash_password(next_pass), now, uid))
                        conn.execute("UPDATE password_resets SET used = 1 WHERE id = ?", (r_row["id"],))
                        conn.execute("DELETE FROM sessions WHERE user_id = ?", (uid,))
                    self.send_json({"ok": True, "message": "Senha redefinida com sucesso! Faça login usando seu CPF e a nova senha."})
                    return

                if auth_action == "logout" and method == "POST":
                    token = self.get_session_token()
                    if token:
                        with conn:
                            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (hashlib.sha256(token.encode("utf-8")).hexdigest(),))
                    self.send_json({"ok": True}, 200, [self.build_session_cookie_header("", clear=True)])
                    return

                if auth_action == "change_password" and method == "POST":
                    user = self.get_current_user(conn)
                    if not user:
                        self.send_json({"error": "Faça login para alterar a senha.", "auth_required": True}, 401)
                        return
                    current = str(body.get("current_password") or "")
                    nxt = str(body.get("new_password") or "")
                    if len(nxt) < 6:
                        self.send_json({"error": "A nova senha deve ter pelo menos 6 caracteres."}, 422)
                        return
                    row = conn.execute("SELECT password_hash FROM users WHERE id = ?", (user["id"],)).fetchone()
                    if not row or not verify_password(current, row["password_hash"]):
                        self.send_json({"error": "Senha atual incorreta."}, 401)
                        return
                    with conn:
                        conn.execute("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", (hash_password(nxt), now_iso(), user["id"]))
                    self.send_json({"ok": True})
                    return

                self.send_json({"error": "Ação de autenticação inválida."}, 400)
                return

            # ==================== EXIGE LOGIN ====================
            current_user = self.get_current_user(conn)
            if not current_user:
                self.send_json({"error": "Sessão expirada ou não autenticada. Faça login para continuar.", "auth_required": True}, 401)
                return

            # ==================== CONFIGURAÇÃO DE IA (ADMIN) ====================
            if qs.get("ai_config", [""])[0] == "1":
                if current_user["role"] != "admin":
                    self.send_json({"error": "Apenas administradores podem configurar o motor de IA."}, 403)
                    return
                if method == "GET":
                    self.send_json(get_ai_status(conn))
                    return
                if method == "POST":
                    provider = str(body.get("provider") or "gemini").lower()
                    if provider not in ("gemini", "claude", "openai"):
                        self.send_json({"error": "Provedor de IA inválido."}, 422)
                        return
                    with conn:
                        set_meta(conn, "ai_provider", provider)
                        pver = str(body.get("prompt_version") or "").strip()
                        if pver:
                            intel_now = load_intelligence_config(conn)
                            valid_vers = {v["version"] for v in intel_now["versions"]}
                            if pver in valid_vers:
                                set_meta(conn, "ai_prompt_version", pver)
                        for p in ("gemini", "claude", "openai"):
                            mval = str(body.get(f"model_{p}") or "").strip()
                            if mval:
                                set_meta(conn, f"ai_model_{p}", sanitize_text(mval, default_model_for(p), 120))
                            if body.get(f"clear_key_{p}"):
                                set_meta(conn, f"ai_key_{p}", "")
                            else:
                                kval = str(body.get(f"key_{p}") or "").strip()
                                if kval:
                                    set_meta(conn, f"ai_key_{p}", kval)
                    self.send_json(get_ai_status(conn))
                    return
                self.send_json({"error": "Método não suportado."}, 405)
                return

            # ==================== FICHA DE RESUMO CONTRATUAL ====================
            if qs.get("summary", [""])[0] == "1":
                cid = int(qs.get("id", ["0"])[0] or body.get("id") or 0)
                if cid <= 0:
                    self.send_json({"error": "ID do contrato inválido."}, 400)
                    return
                c_row = conn.execute("SELECT * FROM contracts WHERE id = ?", (cid,)).fetchone()
                if not c_row:
                    self.send_json({"error": "Contrato não encontrado."}, 404)
                    return
                files = get_contract_files(conn, cid)
                ai_status = get_ai_status(conn)

                if method == "GET":
                    self.send_json(
                        {
                            "contract_id": cid,
                            "fornecedor": str(c_row["fornecedor"]),
                            "summary_md": str(c_row["summary_md"] or ""),
                            "provider": str(c_row["summary_provider"] or ""),
                            "model": str(c_row["summary_model"] or ""),
                            "generated_by": str(c_row["summary_generated_by"] or ""),
                            "generated_at": str(c_row["summary_generated_at"] or ""),
                            "files": [{"id": f["id"], "file_name": f["file_name"], "doc_type": f["doc_type"]} for f in files],
                            "ai_ready": ai_status["ai_ready"],
                            "active_provider": ai_status["active_provider"],
                            "active_model": ai_status["active_model"],
                        }
                    )
                    return

                if method == "POST":
                    mode = str(body.get("mode") or "generate")
                    now = now_iso()

                    if mode == "manual":
                        md = str(body.get("summary_md") or "").strip()
                        provider = "manual" if md else ""
                        model = "Edição Manual" if md else ""
                        with conn:
                            conn.execute(
                                "UPDATE contracts SET summary_md = ?, summary_provider = ?, summary_model = ?, summary_generated_by = ?, summary_generated_at = ?, updated_by = ?, updated_at = ? WHERE id = ?",
                                (md, provider, model, current_user["name"], now if md else "", current_user["name"], now, cid),
                            )
                            record_history(
                                conn,
                                cid,
                                "UPDATE",
                                "Ficha de Resumo Contratual salva manualmente" if md else "Ficha de Resumo Contratual removida",
                                {"Ficha de Resumo": {"de": str(c_row["summary_provider"] or "Sem resumo"), "para": provider or "Sem resumo"}},
                                current_user,
                                now,
                            )
                            meta = touch_version(conn, now)
                        self.send_json(
                            {
                                "contract_id": cid,
                                "summary_md": md,
                                "provider": provider,
                                "model": model,
                                "generated_by": current_user["name"],
                                "generated_at": now if md else "",
                                "last_updated": meta["last_updated"],
                                "version": meta["version"],
                            }
                        )
                        return

                    ai_res, ai_err = call_ai_for_summary(conn, c_row, files)
                    if ai_err:
                        msg, code = ai_err
                        self.send_json({"error": msg, "ai_unconfigured": code == 400}, code)
                        return

                    with conn:
                        conn.execute(
                            "UPDATE contracts SET summary_md = ?, summary_provider = ?, summary_model = ?, summary_generated_by = ?, summary_generated_at = ?, updated_by = ?, updated_at = ? WHERE id = ?",
                            (ai_res["summary_md"], ai_res["provider"], ai_res["model"], current_user["name"], now, current_user["name"], now, cid),
                        )
                        record_history(
                            conn,
                            cid,
                            "UPDATE",
                            f"Ficha de Resumo Contratual gerada via IA ({ai_res['provider'].upper()} / {ai_res['model']})",
                            {"Ficha de Resumo": {"de": str(c_row["summary_provider"] or "Sem resumo"), "para": f"{ai_res['provider']} ({ai_res['model']})"}},
                            current_user,
                            now,
                        )
                        meta = touch_version(conn, now)

                    self.send_json(
                        {
                            "contract_id": cid,
                            "summary_md": ai_res["summary_md"],
                            "provider": ai_res["provider"],
                            "model": ai_res["model"],
                            "generated_by": current_user["name"],
                            "generated_at": now,
                            "last_updated": meta["last_updated"],
                            "version": meta["version"],
                        }
                    )
                    return

                self.send_json({"error": "Método não suportado para resumo."}, 405)
                return

            # ==================== GESTÃO DE USUÁRIOS (ADMIN) ====================
            if qs.get("users", [""])[0] == "1":
                if current_user["role"] != "admin":
                    self.send_json({"error": "Apenas administradores podem gerenciar usuários."}, 403)
                    return

                if method == "GET":
                    rows = conn.execute(
                        "SELECT id, name, username, cpf, email, role, status, active, created_at, updated_at "
                        "FROM users ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id ASC"
                    ).fetchall()
                    self.send_json(
                        {
                            "users": [
                                {
                                    "id": int(r["id"]),
                                    "name": str(r["name"]),
                                    "username": str(r["username"]),
                                    "cpf": format_cpf(str(r["cpf"] or r["username"])),
                                    "email": str(r["email"] or ""),
                                    "role": str(r["role"]),
                                    "status": str(r["status"] or "approved"),
                                    "active": int(r["active"]) == 1,
                                    "created_at": str(r["created_at"]),
                                    "updated_at": str(r["updated_at"]),
                                }
                                for r in rows
                            ],
                            "pending_users_count": get_pending_users_count(conn),
                        }
                    )
                    return

                if method == "POST":
                    name = sanitize_text(body.get("name"), "", 120)
                    cpf = normalize_cpf(body.get("cpf") or body.get("username") or "")
                    email = normalize_corp_email(body.get("email") or "")
                    password = str(body.get("password") or "")
                    role = "admin" if body.get("role") == "admin" else "editor"
                    if not name:
                        self.send_json({"error": "Informe o nome completo."}, 422)
                        return
                    if not is_valid_cpf(cpf):
                        self.send_json({"error": "Informe um CPF válido (11 dígitos)."}, 422)
                        return
                    if not is_valid_corp_email(email):
                        self.send_json({"error": "O e-mail deve ser do domínio @objetivaatacadista.com.br."}, 422)
                        return
                    if len(password) < 6:
                        self.send_json({"error": "A senha deve ter pelo menos 6 caracteres."}, 422)
                        return
                    if conn.execute("SELECT id FROM users WHERE cpf = ? OR username = ? OR LOWER(email) = ?", (cpf, cpf, email)).fetchone():
                        self.send_json({"error": "Este CPF ou e-mail já está cadastrado."}, 409)
                        return
                    now = now_iso()
                    with conn:
                        cur = conn.execute(
                            "INSERT INTO users (name, username, cpf, email, password_hash, role, status, active, created_at, updated_at) "
                            "VALUES (?, ?, ?, ?, ?, ?, 'approved', 1, ?, ?)",
                            (name, cpf, cpf, email, hash_password(password), role, now, now),
                        )
                    self.send_json({"ok": True, "id": cur.lastrowid, "pending_users_count": get_pending_users_count(conn)}, 201)
                    return

                if method == "PUT":
                    uid = int(body.get("id") or qs.get("id", ["0"])[0] or 0)
                    target = conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
                    if not target:
                        self.send_json({"error": "Usuário não encontrado."}, 404)
                        return
                    name = sanitize_text(body.get("name", target["name"]), str(target["name"]), 120)
                    role = "admin" if body.get("role", target["role"]) == "admin" else "editor"
                    status = str(body.get("status") or target["status"] or "approved")
                    if status not in ("approved", "pending", "rejected", "disabled"):
                        status = "approved"
                    active = (1 if body["active"] else 0) if "active" in body else (1 if status == "approved" else 0)
                    if status == "approved" and "active" not in body:
                        active = 1
                    if active == 0 and status == "approved":
                        status = "disabled"
                    if active == 1 and status == "disabled":
                        status = "approved"
                    if uid == current_user["id"] and (active == 0 or role != "admin" or status != "approved"):
                        self.send_json({"error": "Você não pode desativar ou remover seu próprio perfil de administrador."}, 422)
                        return
                    now = now_iso()
                    new_pass = str(body.get("password") or "")
                    with conn:
                        if new_pass:
                            if len(new_pass) < 6:
                                self.send_json({"error": "A nova senha deve ter pelo menos 6 caracteres."}, 422)
                                return
                            conn.execute(
                                "UPDATE users SET name = ?, role = ?, status = ?, active = ?, password_hash = ?, updated_at = ? WHERE id = ?",
                                (name, role, status, active, hash_password(new_pass), now, uid),
                            )
                        else:
                            conn.execute(
                                "UPDATE users SET name = ?, role = ?, status = ?, active = ?, updated_at = ? WHERE id = ?",
                                (name, role, status, active, now, uid),
                            )
                        if active == 0 or status != "approved":
                            conn.execute("DELETE FROM sessions WHERE user_id = ?", (uid,))
                    self.send_json({"ok": True, "pending_users_count": get_pending_users_count(conn)})
                    return

                self.send_json({"error": "Método não suportado para usuários."}, 405)
                return

            # ==================== DOWNLOAD / VISUALIZAÇÃO DE PDF ====================
            if method == "GET" and qs.get("file", [""])[0] == "1":
                file_id = int(qs.get("file_id", ["0"])[0] or 0)
                cid = int(qs.get("id", ["0"])[0] or 0)
                if file_id > 0:
                    row = conn.execute("SELECT file_name, stored_name FROM contract_files WHERE id = ?", (file_id,)).fetchone()
                elif cid > 0:
                    row = conn.execute("SELECT file_name, stored_name FROM contract_files WHERE contract_id = ? ORDER BY id ASC LIMIT 1", (cid,)).fetchone()
                else:
                    self.send_json({"error": "Parâmetro de arquivo inválido."}, 400)
                    return
                if not row or not row["stored_name"]:
                    self.send_json({"error": "PDF não encontrado para este contrato."}, 404)
                    return
                full_path = UPLOADS_DIR / Path(row["stored_name"]).name
                if not full_path.is_file():
                    self.send_json({"error": "Arquivo PDF não encontrado no servidor."}, 404)
                    return
                data_bytes = full_path.read_bytes()
                disp = "attachment" if qs.get("download", [""])[0] == "1" else "inline"
                safe_disp_name = str(row["file_name"] or "contrato.pdf").replace('"', "").replace("\r", "").replace("\n", "")
                self.send_response(200)
                self.send_header("Content-Type", "application/pdf")
                self.send_header("Content-Disposition", f'{disp}; filename="{safe_disp_name}"')
                self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Content-Length", str(len(data_bytes)))
                self.end_headers()
                self.wfile.write(data_bytes)
                return

            # ==================== CONTRATOS & HISTÓRICO ====================
            if method == "GET":
                if qs.get("meta", [""])[0] == "1":
                    count = conn.execute("SELECT COUNT(*) FROM contracts").fetchone()[0]
                    self.send_json(
                        {
                            "last_updated": get_meta(conn, "last_updated") or now_iso(),
                            "version": get_meta(conn, "version") or "0",
                            "count": count,
                            "pending_users_count": get_pending_users_count(conn) if current_user["role"] == "admin" else 0,
                            "storage": "sqlite-local",
                        }
                    )
                    return

                if qs.get("history", [""])[0] == "1":
                    cid = int(qs.get("id", ["0"])[0] or 0)
                    if cid > 0:
                        rows = conn.execute(
                            "SELECT id, contract_id, action, summary, changes_json, user_name, created_at FROM contract_history WHERE contract_id = ? ORDER BY id DESC LIMIT 100",
                            (cid,),
                        ).fetchall()
                    else:
                        rows = conn.execute(
                            "SELECT id, contract_id, action, summary, changes_json, user_name, created_at FROM contract_history ORDER BY id DESC LIMIT 100"
                        ).fetchall()
                    history = []
                    for r in rows:
                        try:
                            ch = json.loads(r["changes_json"])
                        except Exception:
                            ch = {}
                        history.append(
                            {
                                "id": int(r["id"]),
                                "contract_id": int(r["contract_id"]),
                                "action": str(r["action"]),
                                "summary": str(r["summary"]),
                                "changes": ch,
                                "user_name": str(r["user_name"] or "Sistema"),
                                "created_at": str(r["created_at"]),
                            }
                        )
                    self.send_json({"history": history})
                    return

                files_map = get_all_files_grouped(conn)
                rows = conn.execute("SELECT * FROM contracts ORDER BY id ASC").fetchall()
                self.send_json(
                    {
                        "contracts": [row_to_contract(r, files_map.get(int(r["id"]), [])) for r in rows],
                        "last_updated": get_meta(conn, "last_updated") or now_iso(),
                        "version": get_meta(conn, "version") or "0",
                        "storage": "sqlite-local",
                    }
                )
                return

            if method == "POST":
                item, err = validate_payload(body)
                if err:
                    self.send_json({"error": err}, 422)
                    return
                doc_type = sanitize_text(body.get("pdf_doc_type"), "Contrato Original", 80)
                now = now_iso()
                with conn:
                    cur = conn.execute(
                        """
                        INSERT INTO contracts (
                            status, fornecedor, cod, cnpj, objeto, cc, tipo, plano,
                            mensal, anual, anual_obs, inicio, termino, denuncia, observacoes,
                            pdf_name, pdf_path, summary_md, summary_provider, summary_model,
                            summary_generated_by, summary_generated_at, created_by, updated_by, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', '', '', '', '', ?, ?, ?, ?)
                        """,
                        (
                            item["status"], item["fornecedor"], item["cod"], item["cnpj"], item["objeto"],
                            item["cc"], item["tipo"], item["plano"], item["mensal"], item["anual"],
                            item["anual_obs"], item["inicio"], item["termino"], item["denuncia"],
                            item["observacoes"], current_user["name"], current_user["name"], now, now,
                        ),
                    )
                    new_id = cur.lastrowid
                    saved_pdfs = save_uploaded_pdfs(conn, new_id, pdf_files, doc_type, current_user["name"], now)
                    sync_legacy_pdf_columns(conn, new_id)
                    pdf_names = [x["file_name"] for x in saved_pdfs]
                    summary = f"Contrato criado: {item['fornecedor']}" + (f" (PDFs: {', '.join(pdf_names)})" if pdf_names else "")
                    record_history(conn, new_id, "CREATE", summary, item, current_user, now)
                    meta = touch_version(conn, now)

                row = conn.execute("SELECT * FROM contracts WHERE id = ?", (new_id,)).fetchone()
                self.send_json(
                    {
                        "contract": row_to_contract(row, get_contract_files(conn, new_id)),
                        "last_updated": meta["last_updated"],
                        "version": meta["version"],
                    },
                    201,
                )
                return

            if method == "PUT":
                cid = int(qs.get("id", ["0"])[0] or body.get("id") or 0)
                if cid <= 0:
                    self.send_json({"error": "ID do contrato inválido."}, 400)
                    return
                old_row = conn.execute("SELECT * FROM contracts WHERE id = ?", (cid,)).fetchone()
                if not old_row:
                    self.send_json({"error": "Contrato não encontrado."}, 404)
                    return
                item, err = validate_payload(body)
                if err:
                    self.send_json({"error": err}, 422)
                    return

                doc_type = sanitize_text(body.get("pdf_doc_type"), "Termo Aditivo / Anexo", 80)
                now = now_iso()

                before_files = get_contract_files(conn, cid)
                before_names = [f["file_name"] for f in before_files]
                files_to_delete_on_disk = []

                remove_ids = []
                raw_rem = str(body.get("remove_file_ids") or "").strip()
                if raw_rem:
                    for part in raw_rem.split(","):
                        if part.strip().isdigit():
                            remove_ids.append(int(part.strip()))
                if str(body.get("remove_pdf") or "") == "1":
                    remove_ids.extend([bf["id"] for bf in before_files])
                remove_ids = list(dict.fromkeys(remove_ids))

                with conn:
                    for fid in remove_ids:
                        frow = conn.execute("SELECT stored_name FROM contract_files WHERE id = ? AND contract_id = ?", (fid, cid)).fetchone()
                        if frow:
                            files_to_delete_on_disk.append(str(frow["stored_name"]))
                            conn.execute("DELETE FROM contract_files WHERE id = ? AND contract_id = ?", (fid, cid))

                    save_uploaded_pdfs(conn, cid, pdf_files, doc_type, current_user["name"], now)
                    sync_legacy_pdf_columns(conn, cid)

                    after_files = get_contract_files(conn, cid)
                    after_names = [f["file_name"] for f in after_files]

                    field_labels = {
                        "status": "Status", "fornecedor": "Fornecedor", "cod": "Código", "cnpj": "CNPJ/CPF",
                        "objeto": "Objeto", "cc": "Centro de Custo", "tipo": "Tipo", "plano": "Plano Financeiro",
                        "mensal": "Valor Mensal", "anual": "Valor Anual", "anual_obs": "Obs. Anual",
                        "inicio": "Data Início", "termino": "Data Término", "denuncia": "Prazo Denúncia", "observacoes": "Observações",
                    }
                    diff = {}
                    for col, label in field_labels.items():
                        before = old_row[col]
                        after = item[col]
                        if col in ("mensal", "anual"):
                            b_num = None if before is None else round(float(before), 2)
                            a_num = None if after is None else round(float(after), 2)
                            if b_num != a_num:
                                diff[label] = {"de": b_num, "para": a_num}
                        elif str(before or "") != str(after or ""):
                            diff[label] = {"de": str(before or ""), "para": str(after or "")}

                    if ", ".join(before_names) != ", ".join(after_names):
                        diff["Anexos PDF"] = {
                            "de": ", ".join(before_names) if before_names else "Sem anexo",
                            "para": ", ".join(after_names) if after_names else "Sem anexo",
                        }

                    conn.execute(
                        """
                        UPDATE contracts
                        SET status = ?, fornecedor = ?, cod = ?, cnpj = ?, objeto = ?, cc = ?, tipo = ?,
                            plano = ?, mensal = ?, anual = ?, anual_obs = ?, inicio = ?, termino = ?, denuncia = ?,
                            observacoes = ?, updated_by = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            item["status"], item["fornecedor"], item["cod"], item["cnpj"], item["objeto"],
                            item["cc"], item["tipo"], item["plano"], item["mensal"], item["anual"],
                            item["anual_obs"], item["inicio"], item["termino"], item["denuncia"],
                            item["observacoes"], current_user["name"], now, cid,
                        ),
                    )
                    if diff:
                        record_history(conn, cid, "UPDATE", f"Campos alterados: {', '.join(diff.keys())}", diff, current_user, now)
                    meta = touch_version(conn, now)

                for sn in files_to_delete_on_disk:
                    remove_pdf_file(sn)

                row = conn.execute("SELECT * FROM contracts WHERE id = ?", (cid,)).fetchone()
                self.send_json(
                    {
                        "contract": row_to_contract(row, get_contract_files(conn, cid)),
                        "changes": diff,
                        "last_updated": meta["last_updated"],
                        "version": meta["version"],
                    }
                )
                return

            if method == "DELETE":
                cid = int(qs.get("id", ["0"])[0] or body.get("id") or 0)
                if cid <= 0:
                    self.send_json({"error": "ID do contrato inválido."}, 400)
                    return
                old_row = conn.execute("SELECT * FROM contracts WHERE id = ?", (cid,)).fetchone()
                if not old_row:
                    self.send_json({"error": "Contrato não encontrado."}, 404)
                    return
                old_files = get_contract_files(conn, cid)
                now = now_iso()
                with conn:
                    record_history(conn, cid, "DELETE", f"Contrato excluído: {old_row['fornecedor']}", row_to_contract(old_row, old_files), current_user, now)
                    conn.execute("DELETE FROM contract_files WHERE contract_id = ?", (cid,))
                    conn.execute("DELETE FROM contracts WHERE id = ?", (cid,))
                    meta = touch_version(conn, now)

                for f in old_files:
                    remove_pdf_file(f["stored_name"])
                remove_pdf_file(old_row["pdf_path"] or "")

                self.send_json({"deleted": True, "id": cid, "last_updated": meta["last_updated"], "version": meta["version"]})
                return

            self.send_json({"error": "Método HTTP não suportado."}, 405)
        except ValueError as ve:
            self.send_json({"error": str(ve)}, 422)
        except Exception as exc:
            sys.stderr.write(f"[API ERROR] {exc}\n")
            self.send_json({"error": "Erro interno ao processar a solicitação."}, 500)
        finally:
            conn.close()


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = (os.name != "nt")


def get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def main():
    port = int(os.environ.get("PORT", "8088"))
    host = os.environ.get("HOST", "0.0.0.0")
    open_browser = "--open" in sys.argv

    conn = get_conn()
    ensure_schema(conn)
    seed_if_needed(conn)
    conn.close()

    server = ReusableThreadingHTTPServer((host, port), ContratosHandler)
    lan_ip = get_lan_ip()
    print("Objetiva Contratos rodando!")
    print(f"  Neste computador : http://localhost:{port}  (ou http://127.0.0.1:{port})")
    print(f"  No celular / WiFi: http://{lan_ip}:{port}")
    print(f"  Banco SQLite     : {DB_PATH}")
    print(f"  PDFs anexados    : {UPLOADS_DIR}")
    print("Pressione Ctrl+C para encerrar.")
    sys.stdout.flush()

    if open_browser:
        threading.Timer(0.6, lambda: webbrowser.open(f"http://localhost:{port}")).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServidor encerrado.")
        server.server_close()


if __name__ == "__main__":
    main()
