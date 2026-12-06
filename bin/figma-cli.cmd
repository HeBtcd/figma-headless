@echo off
setlocal
node "%~dp0..\src\cli\main.mjs" %*
exit /b %ERRORLEVEL%
