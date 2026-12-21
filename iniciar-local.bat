@echo off
chcp 65001 >nul
title Objetiva Atacadista - Controle de Contratos (Servidor Local)
cd /d "%~dp0"
echo =================================================================
echo   OBJETIVA ATACADISTA - CONTROLE E ALERTA DE CONTRATOS
echo   Iniciando servidor em http://localhost:8088
echo   Todas as alteracoes ficam salvas em data\contratos.db
echo =================================================================
python server.py --open
if errorlevel 1 (
  echo.
  echo Se o servidor ja estiver rodando em outra janela, abrindo o painel...
  start "" "http://localhost:8088"
)
pause
