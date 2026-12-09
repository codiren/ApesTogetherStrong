# Apes Together Strong

Multiplayer for **DinoSystem** (Construct 3 game), plus **Apes Mod Launcher**, a small mod loader the multiplayer mod runs on.

**This repo contains no game files.** You need your own copy of DinoSystem (Steam). The launcher keeps an untouched backup of
*your* `www\assets.dat` and builds a patched one from it.

Made for DinoSystem **v0.99.2.0**.

## Install (Windows)
1. On this page click the green **Code** button -> **Download ZIP**, and extract it (right-click the ZIP -> **Extract All**).
2. In the extracted folder, double-click **`install.bat`**.
3. Start DinoSystem from Steam. **Check the bottom-left corner of the main menu**: it should show
   ```
   Apes Together Strong (multiplayer) v0.2.0 - made for v0.99.2.0
   Apes Mod Launcher v0.2.0 - 1 mod(s) loaded
   ```
   and the menu has a **Multiplayer** button. If those lines are missing, the game isn't patched: close it and run
   `install.bat` again. (A yellow line means the mod was made for a different game version; red means it failed to load.)
4. Click **Multiplayer** -> **Connect**.

That's it. `install.bat` finds DinoSystem in your Steam libraries (if it can't, it asks you to pick `DinoSystem.exe`),
copies the mod into the game folder and patches the game. Close the game before running it.
If Windows shows "Windows protected your PC", click **More info** -> **Run anyway**; if it asks for administrator
permission, click **Yes**. You can delete the downloaded folder afterwards.

After a **DinoSystem update** (or Steam "verify files") the patch is gone: run `install.bat` again.

### Other ways
- **Manual install:** copy the **`Apes`** folder and **`Apes Mod Launcher.bat`** into the game folder (Steam: right-click
  DinoSystem -> **Manage** -> **Browse local files**; usually `C:\Program Files (x86)\Steam\steamapps\common\DinoSystem`),
  then double-click `Apes Mod Launcher.bat` there and press **P**, then **Enter** (patches the game and starts it).
- **Launcher menu:** `Apes Mod Launcher.bat` in the game folder also turns mods on/off (number keys), opens the mods folder
  (**O**) and undoes everything (**R** = restore the original game).

Details: [`Apes/README.txt`](Apes/README.txt) (launcher, making mods) and
[`Apes/mods/apes-together-strong/README.md`](Apes/mods/apes-together-strong/README.md) (multiplayer, hosting a server).

## Hosting a server
Node.js is included (no install needed). Run `Start Server.bat` in `Apes/mods/apes-together-strong/` (or press **Host** in the in-game Multiplayer panel).
Linux: `start-server.sh`. Options are listed in the mod's README.

## Layout
- `install.bat` -> `Apes/install.ps1` - one-click installer
- `Apes/` - launcher (`apes.ps1`), loader (`loader/`), mods (`mods/<id>/`)
- `modding/tools/` - dev tools: `bundle.js` (read/write `assets.dat`), `serve.js` (run the game in a browser for testing)
