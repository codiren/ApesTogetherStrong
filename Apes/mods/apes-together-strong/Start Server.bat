@echo off
rem Apes Together Strong - dedicated server (terminal only, no game needed).
rem Players add this PC's address (e.g. 192.168.1.20:7777) in the game's Multiplayer menu.
rem Options: --port 7777  --name "My Server"  --max 16  --world world  --pvp on/off  --autosave 60  --resync 5
rem          --sim on/off      run the world simulator (a hidden copy of the game that owns dinosaurs, weather, time)
rem          --always-on       keep the world running even with nobody in it
rem          --max-speed 400   anti-cheat movement limit (px/s)
rem The world is kept in server\worlds\<world>\ and loaded every time the server starts.
title Apes Together Strong server
where node >nul 2>nul || (echo Node.js is required to host a server: https://nodejs.org & pause & exit /b 1)
node "%~dp0server\server.js" --port 7777 --name "Apes Server" %*
pause
