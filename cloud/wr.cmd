@echo off
rem Wrangler 4 on Node 22 without switching the global nvm version.
rem Clears the machine-wide CLOUDFLARE_API_TOKEN (it has no account access) so the
rem browser login from "wr login" is used instead.
set CLOUDFLARE_API_TOKEN=
"C:\Users\you\AppData\Local\nvm\v22.13.0\node.exe" "%~dp0node_modules\wrangler\bin\wrangler.js" %*
