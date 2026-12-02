@echo off
REM Gives the agent FULL access: all files + terminal commands.
cd /d "%~dp0"
REM Where packages, logs and settings are kept. Empty = this folder.
REM Example:  set "DATA_DIR=D:\MCP-A-data"
set "DATA_DIR="
set "MCPA_DATA_DIR=%DATA_DIR%"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-MCP.ps1" -Mode Full
echo.
pause
