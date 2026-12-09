# Apes Together Strong (multiplayer)

## Hosting
Press **Host** in the game's Multiplayer panel (tick **World simulator** to have the server run the world itself), or run
`Start Server.bat` / `Start Server (no sim).bat` yourself (Node.js is included in `server/node/`). Players open Multiplayer in the main menu,
add `<your-ip>:7777`, connect, press **Play**.

Options: `--port 7777 --name "My Server" --max 16 --world world --pvp on|off --autosave 60 --resync 5`
`--sim on|off` (world simulator, default on) `--always-on` (keep simulating with nobody in the world)
`--max-speed 400` (anti-cheat movement limit, px/s) `--browser <path to msedge/chrome>` `--sim-debug <port>`.

The world lives in `server/worlds/<world>/` and is loaded every time the server starts (never regenerated):
`world.json` (+ `world.prev.json` backup), `players/<name>.json` (each character, + `.prev`).
Delete the folder (or use another `--world`) for a fresh world.

## How it works
- **World simulator**: the server starts a hidden, muted Microsoft Edge running this game (served from the game's own
  `assets.dat`, with only this mod). It loads the saved world, owns the dinosaurs, time and weather, saves the world every
  `--autosave` seconds and pauses when nobody is in the world. No player's game (pausing, lag, leaving) affects the world.
  Without the simulator (`--sim off`) the first player in the world runs it instead, as before.
- No world yet: the first player's Play button says **Create world** - they go through the game's New Game screen and
  the generated world is uploaded. After that the world is only ever loaded.
- Joining: you get the simulator's current world with your own character in it. New players get the game's own
  character creator (via God mode's *Survive!*) inside the server's world - nothing is generated - and spawn where the
  game picks.
- The tutorial is off and the game can't be paused in multiplayer.
- Other players are copies of the game's own body-part sprites on the animals' layer, posed every frame exactly like
  theirs (walk, attack, jump, held items). Point at one for the game's name tag; **X** inspects them.
- Looks: every body part's tint and effects (skin tone, hair colour, lighting/contrast) are copied, so others look
  exactly as on their own screen.
- What you do is drawn for everyone near you: world objects next to you (a tree shaking or falling as you chop it, a
  fire being fed) take on your screen's state while you change them, and what the game spawns around you (damage
  numbers, chips, blood, splashes) is spawned for them too and follows the original until it's gone.
- Sounds of your actions (swings, chops, hits, steps, jumps, pain, eating, splashes, a tree falling) play for players
  within ~900 px, quieter with distance and panned to your side. Music, UI and ambience stay local.
- Time of day, season, weather and temperature come from the simulator every second, so everyone has the same sky.
- PvP: melee and thrown spears/arrows/stones. The attacker detects the hit, the server checks it, the victim applies it.
- Animals near players are streamed from the simulator; whoever is fighting an animal reports it until the fight ends.
- Buildings, harvested/destroyed objects, dropped/picked-up items and partial changes (half-chopped trees, build
  progress, fire fuel) are sent as edits **live**. The simulator checks each edit and applies it to the real world
  before it is passed on to everyone else.
- Chat: **T**. Commands: `/tp <name>` (asks to teleport to a player; a unique start of the name is enough),
  `/tpaccept` / `/tpdeny` (or click Accept / Decline), `/tpcancel`, `/help`.
- Teleport: after they accept you have to stand still and stay out of combat for 3 s (not attacking or aiming, not hit
  or hitting anyone in the last 10 s, no animal after you, no sudden damage). The server checks the wait, that it saw
  you stand still and that no PvP hit involved you, then moves you next to them. Requests expire after a minute.
- Other players' bodies, their held items, mirrored effects and the name tag are "ghosts": drawn on screen, but the
  game's own logic and saves never see them (it expects exactly one of each body part - an extra one froze your
  controls after grabbing something). If you hold a movement key and can't move, the mod checks every known blocker
  (pause, a stuck grab/drop arm animation, a drag of something gone) and fixes it, and logs what it found.
- **V** is the game's own "hide vegetation" toggle: it fades tree canopies and grass on *your* screen only (handy to
  see under trees). If trees look missing for one player and not another, that player has it on - press V again.
- Area sync: every 2 s the simulator sends each player the list of world objects around them (trees, rocks, logs,
  items lying around...). Your game adds what it's missing, removes what the real world doesn't have and moves
  what's in the wrong place (only after seeing the same difference twice, and never something you just touched or
  are carrying), so one game can't keep a tree the other doesn't have.
- Tree canopies are per-screen: each game spawns them for its own camera (and fades the one you stand under), so they
  are never synced. A tree's "has its canopy" flag isn't shared either; older versions did, which could leave a
  tree without a canopy on one screen - the mod spots and repairs that. The game itself only refreshes canopies when
  *you* walk, stop or land a jump; in a shared world trees also change while you stand still (a teleport, the area
  sync, someone else's edit), so the mod runs the game's own canopy refresh (`DinamiCAP`) every second and right after
  a teleport. Without it a tree could have no canopy on one screen - from above that looks like no tree at all.
- The ESC menu doesn't stop the world; closing it runs the game's own unpause, so your controls come back as normal.

## Anti-cheat (server-side)
- Movement faster than `--max-speed`: rejected, the player is snapped back.
- Hits: reach (melee 70 px, ranged 900 px with the projectile at the target), damage caps, at most one hit per 250 ms.
- Animal reports: only animals near you, plausible movement and health loss.
- Edits: rate-limited; the simulator only accepts changes to things right next to the player.
- Each player can only save their own character; only the world host (the simulator) saves the world.
