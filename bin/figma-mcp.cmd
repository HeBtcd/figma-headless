@echo off
setlocal
node "%~dp0..\bin\figma-mcp" %*
exit /b %ERRORLEVEL%
