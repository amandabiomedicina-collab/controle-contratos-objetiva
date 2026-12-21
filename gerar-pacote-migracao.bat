@echo off
chcp 65001 >nul
title Objetiva Atacadista - Gerar Pacote de Migracao (Empresa / Hostinger)
cd /d "%~dp0"
echo =================================================================
echo   GERANDO PACOTE COMPLETO DE MIGRACAO (EMPRESA / HOSTINGER)
echo   Inclui: sistema, usuarios, contratos, historico e PDFs anexados
echo =================================================================
python -c "import sqlite3, zipfile, datetime, pathlib; base=pathlib.Path('.'); db=base/'data'/'contratos.db'; conn=sqlite3.connect(str(db)) if db.exists() else None; conn and conn.execute('PRAGMA wal_checkpoint(TRUNCATE)') and conn.close(); ts=datetime.datetime.now().strftime('%Y%m%d-%H%M%S'); out=base/f'pacote-migracao-contratos-{ts}.zip'; include=['index.html','README.md','server.py','iniciar-local.bat','gerar-pacote-migracao.bat']; dirs=['assets','api','data']; z=zipfile.ZipFile(out,'w',zipfile.ZIP_DEFLATED); [z.write(base/f, f) for f in include if (base/f).is_file()]; [z.write(p, p.relative_to(base).as_posix()) for d in dirs if (base/d).is_dir() for p in (base/d).rglob('*') if p.is_file() and not p.name.endswith(('-wal','-shm'))]; z.close(); print('\nPacote criado com sucesso em:\n  ' + str(out.resolve()))"
echo.
echo Dica: para subir na Hostinger, basta extrair na pasta public_html/contratos
echo (os arquivos server.py e *.bat podem ser ignorados ou mantidos fora do uso).
echo.
pause
