APES MOD LAUNCHER for DinoSystem
================================

INSTALL
  Easiest: double-click install.bat in the downloaded folder (finds the game, copies this
  in and patches it), then start DinoSystem from Steam. Or by hand:
  1. Put "Apes Mod Launcher.bat" and the "Apes" folder in your DinoSystem folder
     (the one with DinoSystem.exe in it). In Steam: right-click DinoSystem -> Manage ->
     Browse local files opens it. Nothing else from the download is needed.
  2. Close the game, then double-click "Apes Mod Launcher.bat" in that folder.
  3. Press P, then Enter: it patches the game and starts it.

  After that you can start DinoSystem any way you like (Steam, DinoSystem.exe, the
  launcher): the game reads Apes\mods\ every time it starts. Add, edit or remove mods,
  or toggle them in the launcher, then just restart the game - no rebuild needed.
  Exception: if the game is installed under C:\Program Files (x86) (the default Steam
  library), Windows doesn't let the game read Apes\mods, so it uses a copy the launcher
  builds in. After changing mods there, run the launcher and press P again.
  P also sets DinoSystem's package.json to a normal resizable window and lets multiplayer
  reach other PCs (--allow-running-insecure-content); R puts the original back.

AFTER A GAME UPDATE
  The update replaces the game files, which removes the Apes loader. Run the launcher and
  press P once: it backs up the new version and installs the loader again. Each mod shows
  which DinoSystem version it was made for; a yellow warning means it may not work yet.

UNINSTALL
  Run the launcher and press R (restore original game), then delete the "Apes" folder
  and "Apes Mod Launcher.bat".

HOW IT WORKS
  Apes ships NO game files. It keeps an untouched backup of your www\assets.dat in
  Apes\backup\ and builds a new assets.dat from that backup + the small Apes loader.
  When the game starts, the loader reads Apes\mods\ and Apes\config.json from disk
  (through the folder access the game already has) and runs the enabled mods.
  Restore copies the backup back.

INSTALLING MODS
  Put the mod's folder in Apes\mods\ (it must contain a mod.json). Toggle mods on/off
  with the number keys in the launcher.

MAKING MODS
  Apes\mods\<your-mod-id>\
    mod.json   {
                 "id": "your-mod-id",            lowercase, digits, - _ .
                 "name": "Your Mod",
                 "version": "1.0.0",
                 "gameVersion": "v0.99.1.2",     DinoSystem version you made/tested it on (required)
                 "author": "you",
                 "description": "What it does",
                 "entry": "main.js"
               }
    main.js    export default function (apes, mod) {
                 mod.log("hello");                             // console, tagged with your mod id
                 apes.on("layoutchange", (name, prev) => {}); // e.g. "1LayMenu"
                 apes.on("tick", () => {});                    // every frame
                 apes.ui.addMenuLine("extra main-menu text");
                 apes.ui.addMenuButton("My Mod", () => {}, { tooltip: "Hover text" }); // real game button, under Continue
                 const text = await mod.readText("data.txt");  // files in your mod folder (make the function async)
                 const img = await mod.fileUrl("icon.png");    // URL for images, sounds, extra scripts
               }

  Your entry file is loaded as one ES module. To split code over several files, load
  the others with  await import(await mod.fileUrl("other.js"))  rather than a relative import.

  The game uses Construct 3's "advanced minification", so most of Construct's scripting
  API is renamed. runtime.layout.name, runtime.addEventListener and
  runtime.framesPerSecond work; anything else, check in the browser devtools first.

  Rules of the road: ship only your own code. Never include files from the game
  (images, sounds, data.json, scripts) in a mod - load them from the player's copy.
