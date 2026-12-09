# Apes Together Strong

Multiplayer for **DinoSystem** (Construct 3 game), plus **Apes Mod Launcher**, a small mod loader the multiplayer mod runs on.

**This repo contains no game files.** You need your own copy of DinoSystem (Steam). The launcher keeps an untouched backup of
*your* `www\assets.dat` and builds a patched one from it.

Made for DinoSystem **v0.99.2.0**.

## Install (Windows)
1. Copy `Apes Mod Launcher.bat` and the `Apes` folder into your DinoSystem folder (the one with `DinoSystem.exe`).
2. Double-click `Apes Mod Launcher.bat` and press **P** once (patches the game). Then start the game from Steam or the exe.
3. Main menu -> **Multiplayer**, add a server address, connect, press **Play**.

After a DinoSystem update the loader is wiped: run the launcher and press P again. To undo everything press **R** in the launcher.

Details: [`Apes/README.txt`](Apes/README.txt) (launcher, making mods) and
[`Apes/mods/apes-together-strong/README.md`](Apes/mods/apes-together-strong/README.md) (multiplayer, hosting a server).

## Hosting a server
Needs Node.js. Run `Start Server.bat` in `Apes/mods/apes-together-strong/` (or press **Host** in the in-game Multiplayer panel).
Linux: `start-server.sh`. Options are listed in the mod's README.

## Layout
- `Apes/` - launcher (`apes.ps1`), loader (`loader/`), mods (`mods/<id>/`)
- `modding/tools/` - dev tools: `bundle.js` (read/write `assets.dat`), `serve.js` (run the game in a browser for testing)
