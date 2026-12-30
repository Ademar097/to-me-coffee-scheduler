@echo off
rem Double-click to build a new installer from the current source code and install it.
rem Keep this file in English: cmd.exe may misread Chinese. The steps are in scripts\build-and-install.js
title To me coffee
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto no_node
node "scripts\build-and-install.js"
if errorlevel 1 pause
exit /b

:no_node
echo Node.js was not found. Please install it from https://nodejs.org and try again.
pause
