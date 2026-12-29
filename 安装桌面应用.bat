@echo off
chcp 65001 >nul
title 安装学习工作台桌面应用入口
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-shortcut.ps1" -AlsoDesktop -LaunchNow
if errorlevel 1 (
  echo.
  echo [提示] 快捷方式创建失败，可直接双击 启动工作台.bat 启动。
  pause
)
