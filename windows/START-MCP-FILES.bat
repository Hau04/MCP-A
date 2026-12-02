@echo off
REM Gives the agent access to files in chosen folders only (no commands).
REM To skip the question, add: -Folders "C:\Users\YOU\Documents;D:\Projects"
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-MCP.ps1" -Mode Files
echo.
pause
