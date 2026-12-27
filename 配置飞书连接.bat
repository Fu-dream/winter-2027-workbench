@echo off
chcp 65001 >nul
title 飞书 A + B 连接配置向导
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-feishu.ps1"
