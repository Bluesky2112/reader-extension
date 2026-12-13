@echo off
rem Read Aloud Lite - native messaging host launcher.
rem
rem Chrome/Edge spawn this file (the native host manifest points its `path` here).
rem stdout IS the protocol channel: never redirect it, never add logging flags.
rem Host logs go to %LOCALAPPDATA%\ReadAloudLite\host.log (host.py writes them).
rem
rem Point these three variables at your own machine if the paths differ:
rem   READALOUD_PY      python.exe of the venv that has vieneu installed
rem   READALOUD_MODEL   folder that contains hub\models--pnnbao-ump--* snapshots
rem   READALOUD_VOICES  voices.json with the list of voice names (schema 2)
setlocal
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
set "PYTHONNOUSERSITE=1"
set "HF_HUB_OFFLINE=1"
set "HF_HUB_DISABLE_SYMLINKS_WARNING=1"
set "HF_HUB_DISABLE_TELEMETRY=1"
set "TRANSFORMERS_OFFLINE=1"
set "READALOUD_PY=F:\source\reup\client\.venvs\tts\Scripts\python.exe"
set "READALOUD_MODEL=F:\source\reup\client\models\vieneu"
set "READALOUD_VOICES=%APPDATA%\CVSS\voices\voices.json"
"%READALOUD_PY%" -u "%~dp0host.py"
