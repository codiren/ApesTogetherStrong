@echo off
rem Same server without the world simulator: the first player in the world runs the dinosaurs instead
rem (lighter on this PC, but the world only moves while someone is playing).
call "%~dp0Start Server.bat" --sim off %*
