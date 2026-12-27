@echo off
chcp 65001 >nul
title 2027 寒假 50 天与年度竞赛执行工作台
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0server.ps1" -AppWindow
if errorlevel 1 (
  echo.
  echo [提示] 本地服务启动异常，已可改为直接双击 index.html 离线打开。
  pause
)
