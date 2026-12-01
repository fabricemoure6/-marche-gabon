@echo off
chcp 65001 >nul
title Sauvegarde locale - Marche Gabon
cd /d "%~dp0"
node scripts\sauvegarde-locale.mjs
echo.
pause
