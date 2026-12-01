@echo off
setlocal
title Discord server bot
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed.
  echo Download the LTS version from https://nodejs.org , install it, then run this file again.
  pause
  exit /b 1
)

if not exist ".env" (
  copy ".env.example" ".env" >nul
  echo.
  echo A settings file called .env was created and will open in Notepad now.
  echo Paste your bot token after DISCORD_TOKEN= , save the file and close Notepad.
  notepad ".env"
)

if not exist "node_modules" (
  echo Installing the bot's dependencies, please wait...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo "npm install" failed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)

:run
node src\index.js
set "CODE=%ERRORLEVEL%"
if "%CODE%"=="2" (
  echo.
  echo The bot stopped because a setting needs fixing - read the message above.
  echo Fix it, then press any key to start the bot again.
  pause >nul
  goto run
)
echo.
echo The bot stopped (code %CODE%). It restarts by itself in 15 seconds - close this window to stop it.
timeout /t 15 /nobreak >nul
goto run
