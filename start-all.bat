@echo off
cd /d F:\study\Dev_Toolchain\programming\nodejs\claude-web-terminal
start "" /min node server.js
timeout /t 3
start "" /min cloudflared tunnel --url http://localhost:3099
