@echo off
chcp 65001 >nul
title Ouvrir une sauvegarde - Marche Gabon
if "%~1"=="" (
  echo Glissez un fichier .sauvegarde sur ce fichier pour le rendre lisible.
  echo.
  pause
  exit /b
)
cd /d "%~dp0"
node scripts\sauvegarde-locale.mjs --dechiffrer "%~1"
echo.
pause
