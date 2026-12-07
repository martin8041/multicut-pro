@echo off
rem MultiCut Cloud GPU worker on this PC.
rem Copy this file to worker.cmd (git-ignored: it holds the token), fill in the
rem two values, then run install-task.ps1 once.
set MC_API=https://api.YOUR-DOMAIN
set MC_WORKER_TOKEN=PASTE-WORKER_TOKEN-HERE
set MC_FFMPEG=C:\Program Files\VoukoderPro\ffmpeg.exe
set MC_TOOLS=C:\Users\you\Downloads\com.multicutpro.panel\tools

if not exist "%~dp0logs" mkdir "%~dp0logs"
:loop
C:\Users\you\miniconda3\python.exe "%~dp0..\gpu_worker.py" >> "%~dp0logs\worker.log" 2>&1
rem the worker only exits on a crash: wait, then start it again
timeout /t 15 /nobreak >nul
goto loop
