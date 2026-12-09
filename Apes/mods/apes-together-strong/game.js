// Apes Together Strong - access to DinoSystem's engine (Construct 3, advanced-minified).
// Everything minified is found by shape/behaviour at runtime; names/var lists come from the game's own data.json.

const shapeOf = fn => String(fn);
function protoMethod(obj, test) {
	for (let o = Object.getPrototypeOf(obj); o && o !== Object.prototype; o = Object.getPrototypeOf(o))
		for (const k of Object.getOwnPropertyNames(o)) {
			if (k === "constructor") continue;
			const d = Object.getOwnPropertyDescriptor(o, k);
			if (!d.get && typeof d.value === "function" && test(shapeOf(d.value), k)) return k;
		}
	return null;
}

export function createGame(apes) {
	const rt = apes.runtime;
	const G = {
		ready: false,
		types: new Map(),        // name -> objectType (types that had an instance at some point)
		data: null,              // { typesByName: Map(name -> { sid, vars: [names] }), typesBySid: Map(sid -> name) }
		player: null,            // the local Player instance
		_byUid: null, _create: null, _getAll: null, _irt: null, _save: null, _load: null, _getLayer: null, _frame: null, _setAnim: null,
	};

	// ---------- data.json (types, SIDs, instance-variable names) ----------
	G.loadData = async () => {
		if (G.data) return G.data;
		const project = (await (await fetch("data.json")).json()).project;
		const typesByName = new Map(), typesBySid = new Map();
		for (const t of project[3]) {
			if (!Array.isArray(t) || typeof t[0] !== "string") continue;
			// The SID is the first top-level integer > 1e12 after the vars list.
			let sid = null;
			for (let i = 4; i < t.length; i++) if (typeof t[i] === "number" && t[i] > 1e12 && Number.isInteger(t[i])) { sid = String(t[i]); break; }
			const vars = Array.isArray(t[3]) ? t[3].map(v => v[2]) : [];
			const varSids = Array.isArray(t[3]) ? t[3].map(v => String(v[0])) : [];
			typesByName.set(t[0], { sid, vars, varSids });
			if (sid) typesBySid.set(sid, t[0]);
		}
		// Global variables (event sheets): [1, name, type, initial, ?, ?, sid, ?, index] -> name -> sid (keys of a save's events.vars).
		const globals = new Map();
		// Event groups: [3, [?, name], ?, ?, sid, ...] -> name -> sid (keys of a save's events.groups).
		const groups = new Map();
		const walk = a => {
			if (!Array.isArray(a)) return;
			if (a.length === 9 && a[0] === 1 && typeof a[1] === "string" && Number.isInteger(a[6]) && a[6] > 1e12) { if (!globals.has(a[1])) globals.set(a[1], String(a[6])); return; }
			if (a[0] === 3 && Array.isArray(a[1]) && typeof a[1][1] === "string" && Number.isInteger(a[4]) && !groups.has(a[1][1])) groups.set(a[1][1], String(a[4]));
			for (const x of a) walk(x);
		};
		walk(project[6]);
		// Layers: name -> SID (a save's w.l), from every layout ([name, ?, sid, ...], sublayers at 21).
		const layerSids = new Map();
		const layers = ls => { for (const l of ls || []) { if (!Array.isArray(l)) continue; if (typeof l[0] === "string" && Number.isInteger(l[2]) && !layerSids.has(l[0])) layerSids.set(l[0], String(l[2])); if (Array.isArray(l[21])) layers(l[21]); } };
		for (const L of project[5] || []) if (Array.isArray(L)) layers(L[11]);
		// Containers: object types always created/destroyed/saved together ([type index, ...] in project[27]).
		const containers = (Array.isArray(project[27]) ? project[27] : []).filter(c => Array.isArray(c) && c.every(Number.isInteger))
			.map(c => c.map(i => project[3][i]?.[0]).filter(n => typeof n === "string"));
		return G.data = { typesByName, typesBySid, globals, groups, containers, layerSids, remoteLayerSid: layerSids.get("Animali2") || null }; // main.js REMOTE_LAYER
	};

	// ---------- engine fix ----------
	// Loading a save while the main menu is running moves restored objects between layers, and Construct's
	// "leave render cells" step assumes the *new* layer has a render-cell grid - when it doesn't, the whole load
	// crashes ("Cannot read properties of null"). The game itself never loads from the menu, we do. Make that step
	// skip layers without a grid (nothing to remove the object from there anyway).
	G.patchEngine = () => {
		if (G._patched) return true;
		const shape = /^[\w$]+\(\)\{const t=this\.[\w$]+;t!==[\w$]+&&\(this\.[\w$]+\(\)\.[\w$]+\(\)\.[\w$]+\(this\.[\w$]+,t,null\),this\.[\w$]+=[\w$]+\)\}$/;
		for (const g of Object.getOwnPropertyNames(self)) {
			let ns; try { ns = self[g]; } catch { continue; }
			if (!ns || (typeof ns !== "function" && typeof ns !== "object")) continue;
			let keys; try { keys = Object.getOwnPropertyNames(ns); } catch { continue; }
			if (keys.length < 100) continue;
			for (const k of keys) {
				let c; try { c = ns[k]; } catch { continue; }
				if (typeof c !== "function" || !c.prototype) continue;
				for (const m of Object.getOwnPropertyNames(c.prototype)) {
					const d = Object.getOwnPropertyDescriptor(c.prototype, m);
					if (!d || d.get || typeof d.value !== "function" || !shape.test(String(d.value))) continue;
					const orig = d.value;
					c.prototype[m] = function () { try { return orig.call(this); } catch (err) { if (!(err instanceof TypeError)) throw err; } };
					return G._patched = true;
				}
			}
		}
		return false;
	};

	// ---------- minified engine methods ----------
	function findByUid() {
		if (G._byUid) return true;
		const shape = /^[\w$]+\(t\)\{[\w$]+\.[\w$]+\(t\);const e=[\w$]+\.[\w$]+\(t\);return e\?e\.[\w$]+\(\):null\}$/;
		G._byUid = protoMethod(rt, s => shape.test(s));
		return !!G._byUid;
	}
	G.inst = uid => { try { return rt[G._byUid](uid); } catch { return null; } };
	G.alive = i => !!i && G.inst(i.uid) === i;

	/** The engine caps one frame's time at 1/30 s (project minimum framerate 30): below 30 fps game time runs slower
	 * than real time. Raise the cap (found by value - the name is minified). Returns the old value or null. */
	G.setMaxDt = sec => {
		const irt = findInternalRuntime();
		if (!irt) return null;
		const k = G._maxDtKey || Object.getOwnPropertyNames(irt).find(n => { try { return irt[n] === 1 / 30; } catch { return false; } });
		if (!k) return null;
		G._maxDtKey = k;
		const old = irt[k]; irt[k] = sec;
		return old;
	};
	function findInternalRuntime() {
		if (G._irt) return G._irt;
		for (const k of Object.getOwnPropertyNames(rt)) {
			let v; try { v = rt[k]; } catch { continue; }
			if (!v || typeof v !== "object") continue;
			let inner = null; try { inner = v.runtime; } catch {}
			for (const c of [v, inner, ...Object.values(v)]) {
				if (!c || typeof c !== "object") continue;
				const save = protoMethod(c, s => s.includes("c3save:!0"));
				if (!save) continue;
				G._irt = c; G._save = save;
				G._load = protoMethod(c, s => /^[\w$]+\(t\)\{return new Promise\(\(e,s\)=>\{this\.#?[\w$]+=\{[\w$]+:"",[\w$]+:t,resolve:e,reject:s\}\}\)\}$/.test(s));
				return c;
			}
		}
		return null;
	}
	/** Full save state as a JSON string (same thing the game writes for a save slot). */
	G.saveState = async () => { if (!findInternalRuntime()) throw new Error("save function not found"); return G._irt[G._save](); };
	/** The runtime's time scale (what the System "Set time scale" action changes). The save method writes it as
	 *  `timescale:this.<getter>()` and the getter is `return this.<field>` - both names are read from the source. */
	let tsField;
	function timeScaleField() {
		if (tsField !== undefined || !findInternalRuntime()) return tsField;
		const getter = /timescale:this\.([\w$]+)\(\)/.exec(String(G._irt[G._save]))?.[1];
		const field = getter && /^[\w$]+\(\)\{return this\.([\w$]+)\}$/.exec(String(G._irt[getter]))?.[1];
		return tsField = field && typeof G._irt[field] === "number" ? field : null;
	}
	/** The game clock (seconds, scaled) - what "Wait" and "Every X seconds" count in. */
	G.gameTime = () => {
		if (!findInternalRuntime()) return undefined;
		const getter = G._gtGetter ||= /rt:\{time:this\.([\w$]+)\(\)/.exec(String(G._irt[G._save]))?.[1];
		return getter ? G._irt[getter]() : undefined;
	};
	G.getTimeScale = () => { const f = timeScaleField(); return f ? G._irt[f] : undefined; };
	G.setTimeScale = v => { const f = timeScaleField(); if (f) G._irt[f] = v; return !!f; };
	/** Load a save-state JSON string (queued like the game's own "Load from JSON": runs between ticks, fires the game's on-load events). */
	G.loadState = json => { if (!findInternalRuntime() || !G._load) throw new Error("load function not found"); return G._irt[G._load](json); };

	// ---------- global variables (event sheet) ----------
	// The event-sheet manager (private to the runtime) is the object whose save method is `Get(){return{groups:...,cnds:...`.
	// Its class is found among the engine's classes; the instance is caught the next time the game saves itself.
	// It holds a Map(global SID -> variable); a variable's setter is the method that parses numbers on assignment.
	function globalsMap() {
		if (G._globals) return G._globals;
		const re = /^[\w$]+\(\)\{return\{groups:this\.[\w$]+\(\),cnds:/;
		let cls = null, meth = null;
		for (const g of Object.getOwnPropertyNames(self)) {
			let ns; try { ns = self[g]; } catch { continue; }
			if (!ns || (typeof ns !== "function" && typeof ns !== "object")) continue;
			let keys; try { keys = Object.getOwnPropertyNames(ns); } catch { continue; }
			if (keys.length < 100) continue;
			for (const k of keys) {
				let c; try { c = ns[k]; } catch { continue; }
				if (typeof c !== "function" || !c.prototype) continue;
				for (const m of Object.getOwnPropertyNames(c.prototype)) {
					const d = Object.getOwnPropertyDescriptor(c.prototype, m);
					if (d && typeof d.value === "function" && re.test(String(d.value))) { cls = c; meth = m; break; }
				}
				if (cls) break;
			}
			if (cls) break;
		}
		if (!cls || !findInternalRuntime()) return null;
		const orig = cls.prototype[meth];
		let mgr = null;
		cls.prototype[meth] = function () { mgr = this; return orig.call(this); };
		try { G._irt[G._save](); } finally { cls.prototype[meth] = orig; }
		if (!mgr) return null;
		G._esm = mgr; G._esmGet = meth;
		const anySid = +[...G.data.globals.values()][0];
		for (const k of Object.getOwnPropertyNames(mgr)) if (mgr[k] instanceof Map && mgr[k].has(anySid)) G._globals = mgr[k];
		return G._globals || null;
	}
	/** The event sheets' own state, as in a save: { groups, cnds, acts, vars, waits } (waits = pending "Wait" actions). */
	G.eventsState = () => { globalsMap(); return G._esm ? G._esm[G._esmGet]() : null; };
	/** Load just that part back (the load method: `(t){this.a(t.groups),this.b(t.cnds),...,this.e(t.waits)}`). */
	G.loadEventsState = json => {
		globalsMap();
		if (!G._esm) throw new Error("event sheet manager not found");
		const m = G._esmLoad ||= protoMethod(G._esm, s => /^[\w$]+\(t\)\{this\.[\w$]+\(t\.groups\),this\.[\w$]+\(t\.cnds\)/.test(s));
		if (!m) throw new Error("events load method not found");
		G._esm[m](json);
	};
	const globalVar = name => { const sid = G.data?.globals.get(name); return sid ? globalsMap()?.get(+sid) : null; };
	G.setGlobal = (name, value) => {
		const v = globalVar(name);
		if (!v) return false;
		if (!G._setGlobal) G._setGlobal = protoMethod(v, s => s.includes('"number"!=typeof t&&(t=parseFloat(t))'));
		if (!G._setGlobal) return false;
		v[G._setGlobal](value);
		return true;
	};
	G.getGlobal = name => {
		const v = globalVar(name);
		if (!v) return undefined;
		if (!G._getGlobal) G._getGlobal = protoMethod(v, s => /^[\w$]+\(\)\{return this\.[\w$]+\?this\.[\w$]+:this\.[\w$]+\.[\w$]+\(\)\[this\.[\w$]+\]\}$/.test(s));
		try { return G._getGlobal ? v[G._getGlobal]() : undefined; } catch { return undefined; }
	};

	/** runtime.objects (minified name): the own property holding every object type by name. */
	// Its keys are minified too, but every value is an object type with its real .name.
	G.objects = () => {
		if (G._objects) return G._objects;
		for (const k of Object.getOwnPropertyNames(rt)) {
			let v; try { v = rt[k]; } catch { continue; }
			if (!v || typeof v !== "object" || Array.isArray(v)) continue;
			const names = Object.getOwnPropertyNames(v);
			if (names.length < 50) continue;
			const map = new Map();
			for (const n of names) { let t; try { t = v[n]; } catch { continue; } if (t && typeof t === "object" && typeof t.name === "string") map.set(t.name, t); }
			if (map.has("Player") && map.has("Buttnew")) return G._objects = map;
		}
		return null;
	};
	G.type = name => { if (G.types.has(name)) return G.types.get(name); const t = G.objects()?.get(name); if (t) G.types.set(name, t); return t || null; };

	G.create = (typeName, layer, x, y) => {
		const type = G.type(typeName);
		if (!type) return null;
		if (!G._create) G._create = protoMethod(type, s => s.includes("invalid layer parameter"));
		try { return type[G._create](layer, x, y, false); } catch { return null; }
	};
	// ---------- ghosts: instances the mod draws that the game's own logic must never see ----------
	// The event sheets assume one of each body part, one tag, ... - another player's body made of the same object types
	// gets picked by them (e.g. grabbing something waits for "every PlayerPUGNO2's arm swing finished", which a copy never
	// does -> DropAnim stays on -> no WASD). A ghost is taken out of its type's (and families') instance lists, so events,
	// saves and loads don't see it; it stays on its layer (drawn) and in the UID map (G.alive works), with collisions off.
	// The engine removes destroyed instances from those lists by set membership, so destroying a ghost is fine.
	G.ghosts = new WeakSet();
	const ghostQueue = [];
	let gk = null; // minified names, found once by shape
	function ghostKeys(inst) {
		if (gk) return gk;
		const irt = findInternalRuntime();
		if (!irt) return null;
		let uidMap = null, ii = null;
		for (const k of Object.getOwnPropertyNames(irt)) {
			let v; try { v = irt[k]; } catch { continue; }
			if (v instanceof Map && v.size > 100 && v.get(inst.uid) && typeof v.get(inst.uid) === "object") { uidMap = k; ii = v.get(inst.uid); break; }
		}
		if (!ii) return null;
		let cls = null, arr = null;
		for (const p of Object.getOwnPropertyNames(ii)) {
			const o = ii[p];
			if (!o || typeof o !== "object" || Array.isArray(o)) continue;
			for (const q of Object.getOwnPropertyNames(o)) { let a; try { a = o[q]; } catch { continue; } if (Array.isArray(a) && a.includes(ii)) { cls = p; arr = q; break; } }
			if (cls) break;
		}
		if (!cls) return null;
		const oc = ii[cls];
		// "update IIDs": if(!this.<stale>||this.<x>)return;const t=this.<instances>;...
		const upd = protoMethod(oc, s => new RegExp(`^[\\w$]+\\(\\)\\{if\\(!this\\.([\\w$]+)\\|\\|this\\.[\\w$]+\\)return;const t=this\\.${arr.replace(/\$/g, "\\$")};`).test(s));
		const stale = upd && /if\(!this\.([\w$]+)\|\|/.exec(String(oc[upd]))[1];
		// the families an object type belongs to: an own array of other object classes
		let fams = null;
		for (const q of Object.getOwnPropertyNames(oc)) { const a = oc[q]; if (Array.isArray(a) && a !== oc[arr] && a.every(x => x && x.constructor === oc.constructor && x !== oc) && q !== arr) { fams = q; break; } }
		// isCollisionEnabled: the boolean accessor whose setter is `set x(t){this.#t.y(!!t)}`
		let coll = null;
		for (let o = Object.getPrototypeOf(inst); o && o !== Object.prototype && !coll; o = Object.getPrototypeOf(o))
			for (const k of Object.getOwnPropertyNames(o)) {
				const d = Object.getOwnPropertyDescriptor(o, k);
				if (d.set && /^set [\w$]+\(t\)\{this\.#\w+\.[\w$]+\(!!t\)\}$/.test(String(d.set)) && typeof inst[k] === "boolean") { coll = k; break; }
			}
		return gk = { uidMap, cls, arr, stale, fams, coll };
	}
	function unlist(oc, ii) {
		const a = oc?.[gk.arr];
		if (!Array.isArray(a)) return false; // not an object class (a family list can hold other things) - nothing to unlist
		const n = a.indexOf(ii);
		if (n < 0) return false;
		a.splice(n, 1);
		if (gk.stale) oc[gk.stale] = true;
		return true;
	}
	G.flushGhosts = () => {
		for (let n = ghostQueue.length - 1; n >= 0; n--) {
			const inst = ghostQueue[n];
			if (!G.alive(inst)) { ghostQueue.splice(n, 1); continue; }
			const k = ghostKeys(inst);
			if (!k) continue;
			const ii = G._irt[k.uidMap].get(inst.uid), oc = ii?.[k.cls];
			if (!oc || !unlist(oc, ii)) continue; // still pending creation (added to the list at the end of the tick) - next time
			for (const f of (k.fams && oc[k.fams]) || []) unlist(f, ii);
			if (k.coll) try { inst[k.coll] = false; } catch {}
			ghostQueue.splice(n, 1);
		}
	};
	// A ghost's container siblings (made along with it - e.g. a fire's light and particles) are ghosts too: left in the
	// lists, a save would hold them without their (unlisted) sibling, and loading it fails with "missing sibling instance".
	const ghostOne = inst => { if (inst && !G.ghosts.has(inst)) { G.ghosts.add(inst); ghostAll.add(inst); ghostQueue.push(inst); } };
	// Loading a save only clears instances it can find in the type lists - a ghost would outlive the load, still in a
	// layer's draw list but with its world data gone, and the next draw crashes ("reading 'vX'" -> black screen).
	// So every ghost is destroyed before a load (whoever made them re-creates them as needed).
	const ghostAll = new Set();
	G.destroyGhosts = () => {
		let n = 0;
		for (const i of ghostAll) { try { if (G.alive(i)) { i.destroy(); n++; } } catch {} }
		ghostAll.clear(); ghostQueue.length = 0;
		return n;
	};
	G.ghost = inst => {
		if (!inst) return inst;
		ghostOne(inst);
		try { for (const s of inst.otherContainerInstances?.() || []) ghostOne(s); } catch {}
		G.flushGhosts();
		return inst;
	};
	/** Create an instance only the mod knows about (see ghosts). */
	G.createGhost = (typeName, layer, x, y) => G.ghost(G.create(typeName, layer, x, y));
	/** A whole instance's state (the engine's per-instance save/load JSON) - for repairing behaviours it doesn't expose. */
	G.instJson = (inst, edit) => {
		if (!findInternalRuntime() || !ghostKeys(inst)) return null;
		const ii = G._irt[gk.uidMap].get(inst.uid);
		if (!ii) return null;
		const oc = ii[gk.cls];
		const save = protoMethod(oc, s => /instances:this\.[\w$]+\.map\(t=>t\.[\w$]+\(\)\)/.test(s));
		const sname = save && /map\(t=>t\.([\w$]+)\(\)\)/.exec(String(oc[save]))[1];
		const load = protoMethod(oc, s => /\[t\]\.[\w$]+\(i\[t\]\)/.test(s));
		const lname = load && /\[t\]\.([\w$]+)\(i\[t\]\)/.exec(String(oc[load]))[1];
		if (!sname || typeof ii[sname] !== "function") return null;
		const json = ii[sname]();
		if (edit && lname && typeof ii[lname] === "function" && edit(json) !== false) ii[lname](json);
		return json;
	};
	G.all = typeName => {
		const type = G.type(typeName);
		if (!type) return [];
		if (!G._getAll) {
			const shape = /^([\w$]+)\(\)\{return\[\.\.\.this\.([\w$]+)\(\)\]\}$/;
			G._getAll = protoMethod(type, s => shape.test(s)); // first match in prototype order = getAllInstances (second is picked instances)
		}
		try { return type[G._getAll](); } catch { return []; }
	};
	G.layer = name => {
		const layout = rt.layout;
		if (!G._getLayer) {
			for (const k of Object.getOwnPropertyNames(Object.getPrototypeOf(layout))) {
				const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(layout), k);
				if (d.get || typeof d.value !== "function" || d.value.length !== 1 || k === "constructor") continue;
				try { if (layout[k](name)?.name === name) { G._getLayer = k; break; } } catch {}
			}
		}
		try { return G._getLayer ? layout[G._getLayer](name) : null; } catch { return null; }
	};

	/** Name of the layer an instance is on (the accessor is minified: the getter returning a layer-like object). */
	G.layerOf = i => {
		if (!G._layerKey) {
			for (let o = Object.getPrototypeOf(i); o && o !== Object.prototype && !G._layerKey; o = Object.getPrototypeOf(o))
				for (const k of Object.getOwnPropertyNames(o)) {
					const d = Object.getOwnPropertyDescriptor(o, k);
					if (!d.get || k === "layout" || k === "animation") continue;
					let v; try { v = i[k]; } catch { continue; }
					if (v && typeof v === "object" && typeof v.name === "string" && "isVisible" in v) { G._layerKey = k; break; }
				}
		}
		try { return G._layerKey ? i[G._layerKey].name : null; } catch { return null; }
	};
	/** The instance an engine instancecreate/instancedestroy event is about (event.instance is minified). */
	G.eventInstance = e => {
		if (G._evKey && e[G._evKey]?.objectType) return e[G._evKey];
		for (const k of Object.keys(e)) { const v = e[k]; if (v && typeof v === "object" && v.objectType && "uid" in v) { G._evKey = k; return v; } }
		return null;
	};
	/** All instance variables as { name: value }. */
	G.allVars = i => {
		const info = G.data?.typesByName.get(i.objectType.name), v = G.vars(i);
		if (!info || !v) return {};
		const out = {};
		for (const n of info.vars) { const x = v.get(n); if (typeof x !== "object") out[n] = x; }
		return out;
	};

	// Sprite animation: setAnimation(name, from) has "beginning" as its default mode; frame is a get/set accessor.
	G.anim = i => { try { return i.animationName; } catch { return ""; } };
	G.frame = i => {
		// The sprite prototype's first get/set accessor is animationFrame (then speed, repeat-to, ...).
		if (!G._frame) {
			const proto = Object.getPrototypeOf(i);
			for (const k of Object.getOwnPropertyNames(proto)) {
				const d = Object.getOwnPropertyDescriptor(proto, k);
				if (d.get && d.set) { G._frame = k; break; }
			}
		}
		try { return G._frame ? i[G._frame] : 0; } catch { return 0; }
	};
	G.setAnim = (i, name, frame) => {
		try {
			if (!G._setAnim) G._setAnim = protoMethod(i, s => s.includes('="beginning"'));
			if (name && i.animationName !== name) i[G._setAnim](name, "beginning");
			if (frame != null && G.frame(i) !== frame) i[G._frame] = frame;
		} catch {}
	};

	// ---------- instance variables (names are minified; order matches data.json) ----------
	const varsCache = new WeakMap();
	G.vars = inst => {
		let v = varsCache.get(inst);
		if (v) return v;
		const info = G.data?.typesByName.get(inst.objectType.name);
		if (!info || !info.vars.length) return null;
		for (const k of Object.getOwnPropertyNames(inst)) {
			const o = inst[k];
			if (o && typeof o === "object" && Object.getPrototypeOf(o) === Object.prototype && Object.keys(o).length === info.vars.length) {
				const keys = Object.keys(o), map = new Map(info.vars.map((n, idx) => [n, keys[idx]]));
				v = { get: n => o[map.get(n)], set: (n, val) => { if (map.has(n)) o[map.get(n)] = val; }, has: n => map.has(n) };
				varsCache.set(inst, v);
				return v;
			}
		}
		return null;
	};
	G.get = (inst, name) => { try { return G.vars(inst)?.get(name); } catch { return undefined; } }; // (a destroyed instance throws)
	G.set = (inst, name, value) => { try { G.vars(inst)?.set(name, value); } catch {} };

	/** Scan every instance once (after a layout starts / a load) to learn object types and find the player. */
	G.scan = () => {
		if (!findByUid()) return false;
		G.player = G.all("Player")[0] || null;
		if (!G.player || !G.objects()) { // fallback: walk the UIDs
			for (let uid = 0, misses = 0; misses < 40000 && !G.player; uid++) { // worldgen leaves big UID gaps
				const i = G.inst(uid);
				if (!i) { misses++; continue; }
				misses = 0;
				const name = i.objectType.name;
				if (!G.types.has(name)) G.types.set(name, i.objectType);
				if (name === "Player") G.player = i;
			}
		}
		G.ready = !!G.player;
		return G.ready;
	};

	// Layer <-> CSS px, the engine's own conversions (layerToCssPx / cssPxToLayer, minified): found by source shape.
	function layerConv(L, test) {
		const P = Object.getPrototypeOf(L);
		for (const k of Object.getOwnPropertyNames(P)) {
			if (k === "constructor") continue;
			const d = Object.getOwnPropertyDescriptor(P, k);
			if (d.value && /^[\w$]+\(t,e,s=0\)\{/.test(String(d.value)) && test(String(d.value))) return k;
		}
		return null;
	}
	G.layerToCss = (layerName, x, y) => {
		const L = G.layer(layerName);
		if (!L) return null;
		G._l2c ||= layerConv(L, s => /return\[n\+i\.[\w$]+\(\),o\+i\.[\w$]+\(\)\]\}$/.test(s));
		try { return G._l2c ? L[G._l2c](x, y) : null; } catch { return null; }
	};
	G.cssToLayer = (layerName, x, y) => {
		const L = G.layer(layerName);
		if (!L) return null;
		G._c2l ||= layerConv(L, s => /return r\.[\w$]+\(t-i\.[\w$]+\(\),e-i\.[\w$]+\(\),s\)\}$/.test(s));
		try { return G._c2l ? L[G._c2l](x, y) : null; } catch { return null; }
	};

	/** World -> CSS px (for name tags). Player layers have no parallax/scale of their own. */
	G.toScreen = (x, y) => {
		const r = apes.ui.canvasRect();
		if (!r) return null;
		const L = rt.layout, s = L.scale * r.height / 460;
		return { x: r.left + r.width / 2 + (x - L.scrollX) * s, y: r.top + r.height / 2 + (y - L.scrollY) * s, s };
	};

	/** Press a key the way the player would (the game reads window key events). */
	G.key = async (key, code, keyCode, holdMs = 60) => {
		const ev = type => { G.synthetic = true; try { window.dispatchEvent(new KeyboardEvent(type, { key, code, keyCode, which: keyCode, bubbles: true })); } finally { G.synthetic = false; } };
		ev("keydown"); await new Promise(r => setTimeout(r, holdMs)); ev("keyup");
	};
	// The game's pause = global "Paused" (1) + time scale 0, toggled by its event function "Pausa" (what P calls).
	// The runtime exposes self.c3_callFunction(name, params) for event-sheet functions.
	G.isPaused = () => { const p = G.getGlobal("Paused"); return p === undefined ? G.all("tx_PAUSEDtext").some(t => t.isVisible) : p > 0; }; // 1 = paused, 2 = paused under a menu
	G.togglePause = () => { if (typeof self.c3_callFunction !== "function") return false; self.c3_callFunction("Pausa", []); return true; };

	return G;
}
