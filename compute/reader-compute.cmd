@echo off
rem Reader OCR menu in this console (queue, processing, watching, setup, desktop shortcut).
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0reader-compute.ps1" %*
