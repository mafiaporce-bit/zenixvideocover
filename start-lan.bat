@echo off
title ZENIX VideoCover
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Get the LTS version from https://nodejs.org then run this again.
  pause
  exit /b 1
)
if not exist "node_modules\qrcode" (
  echo Installing the app, please wait...
  call npm install
  if errorlevel 1 (
    echo Install failed. Check your internet and try again.
    pause
    exit /b 1
  )
)
node server.mjs --open --lan
pause
