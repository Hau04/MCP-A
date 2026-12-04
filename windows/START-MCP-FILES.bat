@echo off
REM Gives the agent access to files in chosen folders only (no commands).
REM To skip the question, add: -Folders "C:\Users\YOU\Documents;D:\Projects"
cd /d "%~dp0"
REM Where packages, logs and settings are kept. Empty = this folder.
REM Example:  set "DATA_DIR=D:\MCP-A-data"
set "DATA_DIR="
set "MCPA_DATA_DIR=%DATA_DIR%"
REM Optional: use YOUR Cloudflare domain instead of a random link - paste your tunnel token
REM between the quotes. Guide: https://github.com/Hau04/MCP-A/blob/main/docs/custom-domain.md
REM Keep this file private once a token is in it.
set "TUNNEL_TOKEN="
set "MCPA_TUNNEL_TOKEN=%TUNNEL_TOKEN%"
REM Keep the SAME link every time you start this (1 = yes, 0 = a new link each start).
REM The link is a key to this PC while the bridge runs - only give it to your agent.
set "KEEP_LINK=0"
set "MCPA_KEEP_LINK=%KEEP_LINK%"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-MCP.ps1" -Mode Files -Yes
echo.
pause
