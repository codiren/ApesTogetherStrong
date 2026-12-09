// Apes Together Strong - world/character handling on DinoSystem save states (Construct 3 save JSON).
//
// A save state holds every instance of every object type: { rt: {next_uid,...}, types: { <typeSID>: { instances: [...] } }, ... }.
// A player's "character package" is the player rig (Player + its body parts, slots, tags) plus every item pinned to it
// (inventory, held weapons, worn clothes, bag contents). Packages move between worlds by:
//   - dropping the world's own player rig + inventory,
//   - giving our singleton rig parts the world's UIDs (so world objects that point at "the player" keep working),
//   - giving everything else fresh UIDs and rewriting every reference to them.

export const RIG = n => /^(Player|PSlot)/.test(n) || n === "TagAnglePLAYER" || n === "CAPsMask";
export const ITEM = n => /^ogg_/.test(n);

function sidsWhere(data, test) {
	const out = [];
	for (const [name, info] of data.typesByName) if (info.sid && test(name)) out.push(info.sid);
	return out;
}

function refUids(obj, out = []) {
	if (Array.isArray(obj)) { for (const v of obj) refUids(v, out); }
	else if (obj && typeof obj === "object") {
		for (const k in obj) {
			const v = obj[k];
			if (k === "uid" && typeof v === "number") out.push(v);
			else if (v && typeof v === "object") refUids(v, out);
		}
	}
	return out;
}
const pinnedTo = inst => { const out = []; for (const b of Object.values(inst.behs || {})) if (b && typeof b.uid === "number" && b.uid >= 0) out.push(b.uid); return out; };

/** Remove instances (by UID) from a parsed save, e.g. other players' bodies before uploading the world. */
export function stripUids(save, uids) {
	if (!uids.size) return save;
	for (const t of Object.values(save.types)) if (t.instances?.length) t.instances = t.instances.filter(i => !uids.has(i.uid));
	return save;
}

/** Which instances of a parsed save belong to the player: { rig: Map(sid -> [inst]), items: Map(sid -> [inst]), uids: Set } */
// Rig-type instances on this layer are other players' bodies (drawn by the mod), never part of a character. Older
// versions could save some; they'd load back as real extra body parts, which the game's logic chokes on.
const foreign = (data, inst) => !!data.remoteLayerSid && String(inst?.w?.l) === data.remoteLayerSid;
function playerPart(save, data) {
	const rig = new Map(), items = new Map(), uids = new Set();
	for (const sid of sidsWhere(data, RIG)) {
		if (save.types[sid]?.instances?.some(i => foreign(data, i))) save.types[sid].instances = save.types[sid].instances.filter(i => !foreign(data, i));
		const list = save.types[sid]?.instances || [];
		rig.set(sid, list);
		for (const i of list) uids.add(i.uid);
	}
	const itemSids = sidsWhere(data, ITEM);
	for (let changed = true; changed;) { // items pinned to the player, then items pinned to those (bag contents) ...
		changed = false;
		for (const sid of itemSids)
			for (const i of save.types[sid]?.instances || [])
				if (!uids.has(i.uid) && pinnedTo(i).some(u => uids.has(u))) {
					uids.add(i.uid);
					if (!items.has(sid)) items.set(sid, []);
					items.get(sid).push(i);
					changed = true;
				}
	}
	return { rig, items, uids };
}

/** The local player's character package from a parsed save. */
export function extractPackage(save, data) {
	const { rig, items } = playerPart(save, data);
	const types = {};
	for (const [sid, list] of [...rig, ...items]) if (list.length) types[sid] = (types[sid] || []).concat(list);
	const p = rig.get(data.typesByName.get("Player").sid)?.[0];
	return { v: 1, savedAt: Date.now(), types, at: p ? { x: p.w.x, y: p.w.y } : null };
}

/**
 * Put a character package into a parsed world save (replacing the world's player). Mutates and returns `world`.
 * `rename`: set the character's name (for brand-new characters made from the world template).
 */
export function splicePackage(world, pkg, data, { rename } = {}) {
	const mine = playerPart(world, data);
	const worldSingles = new Map(); // sid -> uid of the world's only instance
	for (const [sid, list] of mine.rig) if (list.length === 1) worldSingles.set(sid, list[0].uid);

	// 1. drop the world's player + inventory
	for (const [sid] of mine.rig) if (world.types[sid]) world.types[sid].instances = [];
	for (const [sid, list] of mine.items) { const drop = new Set(list.map(i => i.uid)); world.types[sid].instances = world.types[sid].instances.filter(i => !drop.has(i.uid)); }

	// 2. new UIDs
	const rigSids = new Set(sidsWhere(data, RIG));
	const all = Object.entries(pkg.types).flatMap(([sid, list]) => list.filter(inst => !(rigSids.has(sid) && foreign(data, inst))).map(inst => ({ sid, inst: structuredClone(inst) })));
	const map = new Map();
	const counts = new Map(); for (const { sid } of all) counts.set(sid, (counts.get(sid) || 0) + 1);
	for (const e of all) {
		const single = counts.get(e.sid) === 1 && worldSingles.has(e.sid);
		map.set(e.inst.uid, single ? worldSingles.get(e.sid) : world.rt.next_uid++);
	}

	// 3. rewrite references (hierarchy, pins, uid-holding instance variables)
	const worldUids = new Set();
	for (const t of Object.values(world.types)) for (const i of t.instances || []) worldUids.add(i.uid);
	for (const v of map.values()) worldUids.add(v);
	const remap = obj => {
		if (Array.isArray(obj)) { for (const v of obj) remap(v); return; }
		if (!obj || typeof obj !== "object") return;
		for (const k in obj) {
			const v = obj[k];
			if (k === "uid" && typeof v === "number" && map.has(v)) obj[k] = map.get(v);
			else if (v && typeof v === "object") remap(v);
		}
		// hierarchy children that don't exist in this world (runtime-created helpers of the old world) are dropped
		if (Array.isArray(obj.c) && obj.c.every(c => c && typeof c === "object" && "uid" in c)) obj.c = obj.c.filter(c => worldUids.has(c.uid));
	};
	const nameSid = (() => { const p = data.typesByName.get("Player"); return p.varSids[p.vars.indexOf("PName")]; })();
	for (const { sid, inst } of all) {
		inst.uid = map.get(inst.uid);
		const { uid, ...rest } = inst;
		remap(rest);
		if (inst.ivs) for (const k in inst.ivs) { const v = inst.ivs[k]; if (typeof v === "number" && v >= 100 && Number.isInteger(v) && map.has(v)) inst.ivs[k] = map.get(v); }
		if (rename && data.typesByName.get("Player").sid === sid && inst.ivs) inst.ivs[nameSid] = rename;
		(world.types[sid] ||= { instances: [] }).instances ||= [];
		world.types[sid].instances.push(inst);
	}
	return world;
}

/** Move a whole character package (rig + carried items keep their offsets) so the Player stands at x, y. */
export function movePackage(pkg, x, y) {
	if (!pkg.at) return pkg;
	const dx = x - pkg.at.x, dy = y - pkg.at.y;
	for (const list of Object.values(pkg.types)) for (const i of list) if (i.w) { i.w.x += dx; i.w.y += dy; }
	pkg.at = { x, y };
	return pkg;
}

/** Sanity: exactly one Player in a parsed save (other players' bodies never belong in a world). */
export function playerCount(save, data) {
	return save.types[data.typesByName.get("Player").sid]?.instances?.length || 0;
}
