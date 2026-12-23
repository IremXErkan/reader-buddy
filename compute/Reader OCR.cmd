@echo off
rem Opens the Reader OCR window: the VPS computer-mode queue on this computer.
start "" powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0reader-compute.ps1" -Action Gui
