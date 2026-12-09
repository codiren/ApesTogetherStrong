# Apes Together Strong

Multiplayer for **DinoSystem** (Construct 3 game), plus **Apes Mod Launcher**, a small mod loader the multiplayer mod runs on.

**This repo contains no game files.** You need your own copy of DinoSystem (Steam). The launcher keeps an untouched backup of
*your* `www\assets.dat` and builds a patched one from it.

Made for DinoSystem **v0.99.2.0**.

## Install (Windows)
You don't need git and you don't need to clone anything. You copy 2 things into the game's folder.

1. **Download:** on this page click the green **Code** button -> **Download ZIP**. Open the ZIP
   (double-click it in your Downloads).
2. **Open the game's folder:** in Steam, right-click **DinoSystem** -> **Manage** -> **Browse local files**.
   A folder opens with `DinoSystem.exe` in it (usually
   `C:\Program Files (x86)\Steam\steamapps\common\DinoSystem`).
3. **Copy:** from the ZIP's `ApesTogetherStrong-main` folder, drag these **two** items into the game's folder:
   - the **`Apes`** folder
   - **`Apes Mod Launcher.bat`**

   If Windows asks for administrator permission, click **Continue**. You don't need anything else from the ZIP.
   The game folder should now look like this:
   ```
   DinoSystem\
     Apes\                    <- copied
     Apes Mod Launcher.bat    <- copied
     DinoSystem.exe
     package.json
     www\
     ...
   ```
4. **Patch:** close the game if it's running. Double-click **`Apes Mod Launcher.bat`** in the game's folder. A black window
   with a menu opens: press **P**, then **Enter**. It patches the game and starts it.
   (If Windows shows "Windows protected your PC", click **More info** -> **Run anyway**.)
5. **Play:** main menu -> **Multiplayer**, type your name, pick or add a server, click **Connect**.

From now on you can start the game from Steam as usual. After a **DinoSystem update** (or Steam "verify files")
the patch is gone: double-click the launcher and press **P** again. To undo everything press **R** in the launcher.

Details: [`Apes/README.txt`](Apes/README.txt) (launcher, making mods) and
[`Apes/mods/apes-together-strong/README.md`](Apes/mods/apes-together-strong/README.md) (multiplayer, hosting a server).

## Hosting a server
Needs Node.js. Run `Start Server.bat` in `Apes/mods/apes-together-strong/` (or press **Host** in the in-game Multiplayer panel).
Linux: `start-server.sh`. Options are listed in the mod's README.

## Layout
- `Apes/` - launcher (`apes.ps1`), loader (`loader/`), mods (`mods/<id>/`)
- `modding/tools/` - dev tools: `bundle.js` (read/write `assets.dat`), `serve.js` (run the game in a browser for testing)
