@echo off
REM Gives the agent FULL access: all files + terminal commands.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-MCP.ps1" -Mode Full
echo.
pause
