// Pi Roam Website Annotator — content script.
// Alt+Shift+A toggles annotate mode: click an element or drag a box, type what should change, and Send puts the pins
// into the Pi Roam session the site is bound to (through the background script: screenshot crop + HTTP).
// Pins are kept per URL path in extension storage; their status (open / fixed / dismissed) comes back from Pi Roam
// and shows on the pins.

(() => {
	if (window.__piAnnotatorLoaded) return;
	window.__piAnnotatorLoaded = true;

	const HOST_ID = "pi-roam-annotator-host";
	const PAGE_KEY = () => `pins:${location.origin}${location.pathname}`;

	// ---- state ---------------------------------------------------------------------------------------------------
	let active = false;
	let pins = [];
	let pinSeq = 0;
	let drag = null; // { x0, y0, x, y }
	let editor = null; // { draft, node }
	let root = null; // shadow root
	let el = {}; // named overlay elements
	let toastTimer = null;
	let syncTimer = null;
	let binding = null;

	// ---- storage & messages --------------------------------------------------------------------------------------
	const storageGet = (key) => new Promise((resolve) => chrome.storage.local.get(key, (value) => resolve(value ?? {})));
	const storageSet = (obj) => new Promise((resolve) => chrome.storage.local.set(obj, () => resolve()));
	const runtimeSend = (message) =>
		new Promise((resolve) => {
			try {
				chrome.runtime.sendMessage(message, (answer) => {
					if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
					else resolve(answer ?? { ok: false, error: "no answer" });
				});
			} catch (error) {
				resolve({ ok: false, error: String(error) });
			}
		});

	async function loadPins() {
		const key = PAGE_KEY();
		const got = await storageGet(key);
		pins = Array.isArray(got[key]) ? got[key] : [];
		pinSeq = pins.reduce((max, p) => Math.max(max, p.seq ?? 0), 0) + 1;
	}

	async function savePins() {
		await storageSet({ [PAGE_KEY()]: pins });
	}

	// ---- geometry & descriptors ----------------------------------------------------------------------------------
	function cssEscape(value) {
		if (window.CSS?.escape) return CSS.escape(value);
		return String(value).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
	}

	function isOurUi(event) {
		const path = event.composedPath ? event.composedPath() : [];
		return root !== null && path.includes(root.host);
	}

	/** The smallest accessibility-mirror control (`#access`, `#access-overlay`) whose rectangle holds `point`. */
	function mirrorControlAt(x, y) {
		const candidates = document.querySelectorAll(
			"#access button, #access input, #access-overlay button, #access-overlay input",
		);
		let best = null;
		let bestArea = Number.POSITIVE_INFINITY;
		for (const node of candidates) {
			const rect = node.getBoundingClientRect();
			if (rect.width <= 0 || rect.height <= 0) continue;
			if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
			const area = rect.width * rect.height;
			if (area < bestArea) {
				bestArea = area;
				best = node;
			}
		}
		return best;
	}

	function descriptorFromMirror(node) {
		const rect = node.getBoundingClientRect();
		const holder = node.closest("#access, #access-overlay");
		const holderId = holder?.id ?? "access";
		const tag = node.tagName.toLowerCase();
		const dataId = node.getAttribute("data-id");
		const selector = dataId ? `#${holderId} ${tag}[data-id="${cssEscape(dataId)}"]` : `#${holderId} ${tag}`;
		const role = node.getAttribute("role") || (tag === "input" ? "textbox" : tag);
		const name =
			node.getAttribute("aria-label") ||
			node.getAttribute("placeholder") ||
			(typeof node.value === "string" && node.value ? node.value.slice(0, 80) : "") ||
			"";
		return {
			rect: [rect.left, rect.top, rect.width, rect.height],
			selector,
			role,
			name,
		};
	}

	function cssPath(node) {
		const testAttrs = ["data-testid", "data-test", "data-qa", "data-cy", "data-component"];
		for (const attr of testAttrs) {
			const value = node.getAttribute(attr);
			if (value) return `${node.tagName.toLowerCase()}[${attr}="${cssEscape(value)}"]`;
		}
		if (node.id) return `#${cssEscape(node.id)}`;
		const parts = [];
		let current = node;
		let depth = 0;
		while (
			current &&
			current.nodeType === 1 &&
			depth < 4 &&
			current !== document.body &&
			current !== document.documentElement
		) {
			if (current.id) {
				parts.unshift(`#${cssEscape(current.id)}`);
				break;
			}
			let part = current.tagName.toLowerCase();
			const parent = current.parentElement;
			if (parent) {
				const same = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
				if (same.length > 1) part += `:nth-of-type(${same.indexOf(current) + 1})`;
			}
			parts.unshift(part);
			current = parent;
			depth++;
		}
		return parts.join(" > ");
	}

	function descriptorFromDom(node) {
		if (!node || node.nodeType !== 1) return null;
		if (node === document.documentElement || node === document.body) return null;
		if (node.id === HOST_ID) return null;
		const rect = node.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return null;
		const tag = node.tagName.toLowerCase();
		const explicitRole = node.getAttribute("role");
		let role = explicitRole || tag;
		if (!explicitRole && tag === "a" && node.hasAttribute("href")) role = "link";
		if (!explicitRole && (tag === "input" || tag === "textarea")) role = node.type || tag;
		const text = (node.innerText || "").replace(/\s+/g, " ").trim().slice(0, 60);
		const name =
			node.getAttribute("aria-label") ||
			text ||
			node.getAttribute("alt") ||
			node.getAttribute("placeholder") ||
			node.getAttribute("title") ||
			"";
		return {
			rect: [rect.left, rect.top, rect.width, rect.height],
			selector: cssPath(node),
			role,
			name,
		};
	}

	/** What lies at viewport point `(x, y)`: an accessibility-mirror control first, else the DOM element. */
	function describeAt(x, y) {
		const mirror = mirrorControlAt(x, y);
		if (mirror) return descriptorFromMirror(mirror);
		const node = document.elementFromPoint(x, y);
		if (!node) return null;
		return descriptorFromDom(node);
	}

	// ---- overlay UI ----------------------------------------------------------------------------------------------
	function ensureUi() {
		if (root) return;
		let host = document.getElementById(HOST_ID);
		if (!host) {
			host = document.createElement("div");
			host.id = HOST_ID;
			host.style.cssText = "position:absolute;top:0;left:0;width:0;height:0;z-index:2147483647;";
			document.documentElement.appendChild(host);
		}
		root = host.attachShadow({ mode: "closed" });
		root.innerHTML = `
			<style>
				* { box-sizing: border-box; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
				.hint {
					position: fixed; top: 10px; left: 50%; transform: translateX(-50%);
					display: none; align-items: center; gap: 10px; max-width: 92vw;
					background: #111827ee; color: #f3f4f6; border: 1px solid #374151;
					border-radius: 999px; padding: 6px 10px 6px 16px; font-size: 13px;
					box-shadow: 0 8px 30px #0008; pointer-events: auto; white-space: nowrap;
				}
				.hint.on { display: flex; }
				.hint .sub { color: #9ca3af; overflow: hidden; text-overflow: ellipsis; max-width: 34vw; }
				.hint button {
					border: 0; border-radius: 999px; padding: 5px 12px; font-size: 13px; cursor: pointer;
					background: #2563eb; color: white;
				}
				.hint button.ghost { background: #1f2937; color: #e5e7eb; }
				.hint button:disabled { opacity: .45; cursor: default; }
				.box {
					position: absolute; border: 2px solid #22c55e; background: #22c55e22; border-radius: 4px;
					pointer-events: none; display: none;
				}
				.box.region { border-color: #a855f7; background: #a855f722; }
				.label {
					position: absolute; transform: translate(6px, 18px); background: #111827ee; color: #f3f4f6;
					font-size: 12px; padding: 2px 7px; border-radius: 6px; pointer-events: none; display: none;
					white-space: nowrap; max-width: 60vw; overflow: hidden; text-overflow: ellipsis;
				}
				.marker {
					position: absolute; transform: translate(-50%, -50%); min-width: 24px; height: 24px;
					border-radius: 12px; padding: 0 6px; display: flex; align-items: center; justify-content: center;
					color: white; font-size: 12px; font-weight: 700; cursor: pointer; pointer-events: auto;
					border: 2px solid #ffffffcc; box-shadow: 0 2px 8px #0007; user-select: none;
				}
				.marker.draft { background: #d97706; }
				.marker.open { background: #2563eb; }
				.marker.fixed { background: #16a34a; }
				.marker.dismissed { background: #6b7280; text-decoration: line-through; }
				.editor, .card {
					position: absolute; width: 300px; background: #111827f5; color: #f3f4f6;
					border: 1px solid #374151; border-radius: 12px; padding: 10px; font-size: 13px;
					box-shadow: 0 12px 40px #000a; pointer-events: auto;
				}
				.editor textarea {
					width: 100%; min-height: 64px; resize: vertical; background: #1f2937; color: #f9fafb;
					border: 1px solid #374151; border-radius: 8px; padding: 8px; font-size: 13px; outline: none;
				}
				.editor .row { display: flex; justify-content: space-between; align-items: center; margin-top: 8px; gap: 8px; }
				.editor .what { color: #9ca3af; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 170px; }
				.editor button, .card button {
					border: 0; border-radius: 8px; padding: 5px 11px; font-size: 13px; cursor: pointer;
					background: #2563eb; color: white;
				}
				.editor button.ghost, .card button.ghost { background: #374151; color: #e5e7eb; }
				.card .comment { margin: 6px 0; white-space: pre-wrap; word-break: break-word; }
				.card .meta { color: #9ca3af; font-size: 12px; word-break: break-all; }
				.toast {
					position: fixed; bottom: 18px; left: 50%; transform: translateX(-50%);
					background: #111827f2; color: #f3f4f6; border: 1px solid #374151; border-radius: 10px;
					padding: 8px 14px; font-size: 13px; box-shadow: 0 8px 30px #0008; display: none;
					pointer-events: none; max-width: 80vw;
				}
			</style>
			<div class="hint" part="hint">
				<span class="msg">Annotate: click an element or drag a box</span>
				<span class="sub"></span>
				<button class="send" disabled>Send</button>
				<button class="ghost exit">Exit</button>
			</div>
			<div class="box"></div>
			<div class="label"></div>
			<div class="markers"></div>
			<div class="toast"></div>
		`;
		el = {
			hint: root.querySelector(".hint"),
			hintMsg: root.querySelector(".hint .msg"),
			hintSub: root.querySelector(".hint .sub"),
			send: root.querySelector(".hint .send"),
			exit: root.querySelector(".hint .exit"),
			box: root.querySelector(".box"),
			label: root.querySelector(".label"),
			markers: root.querySelector(".markers"),
			toast: root.querySelector(".toast"),
		};
		el.exit.addEventListener("click", () => setActive(false));
		el.send.addEventListener("click", () => sendUnsent());
	}

	function toast(text, ms = 3500) {
		ensureUi();
		el.toast.textContent = text;
		el.toast.style.display = "block";
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => {
			el.toast.style.display = "none";
		}, ms);
	}

	function refreshHint() {
		if (!root) return;
		const unsent = pins.filter((p) => !p.serverId).length;
		el.send.textContent = unsent > 0 ? `Send ${unsent}` : "Send";
		el.send.disabled = unsent === 0;
		const where = binding?.sessionName
			? `→ session "${binding.sessionName}"`
			: binding === null && pins.some((p) => p.serverId)
				? "no session bound for this site"
				: "";
		el.hintSub.textContent = where;
	}

	function clampToViewport(x, y) {
		const left = Math.min(Math.max(8, x), Math.max(8, window.innerWidth - 316));
		const top = Math.min(Math.max(8, y), Math.max(8, window.innerHeight - 190));
		return [left + window.scrollX, top + window.scrollY];
	}

	function renderMarkers() {
		if (!root) return;
		el.markers.textContent = "";
		for (const pin of pins) {
			const node = document.createElement("div");
			const status = pin.serverId ? pin.status || "open" : "draft";
			node.className = `marker ${status}`;
			node.textContent = status === "fixed" ? "✓" : status === "dismissed" ? "×" : String(pin.seq ?? "");
			node.style.left = `${pin.rect[0] + pin.rect[2] / 2}px`;
			node.style.top = `${pin.rect[1] + pin.rect[3] / 2}px`;
			node.title = pin.comment;
			node.addEventListener("click", (event) => {
				event.stopPropagation();
				openCard(pin, event);
			});
			el.markers.appendChild(node);
		}
	}

	function closeCardOrEditor() {
		for (const node of Array.from(el.markers.querySelectorAll(".card"))) node.remove();
	}

	function openCard(pin) {
		closeCardOrEditor();
		if (!root) return;
		const card = document.createElement("div");
		card.className = "card";
		const status = pin.serverId ? pin.status || "open" : "draft (not sent)";
		card.innerHTML = `<div class="meta"></div><div class="comment"></div><div class="meta detail"></div><div class="row" style="display:flex;gap:8px;margin-top:8px"><button class="ghost del">Delete</button><button class="close">Close</button></div>`;
		card.querySelector(".meta").textContent =
			`${pin.mode === "region" ? "region" : `${pin.role}${pin.name ? ` "${pin.name}"` : ""}`} — ${status}`;
		card.querySelector(".comment").textContent = pin.comment;
		card.querySelector(".detail").textContent = pin.resolution
			? `${pin.status}: ${pin.resolution}`
			: pin.selector || "";
		const [left, top] = clampToViewport(pin.rect[0] + pin.rect[2] + 8, pin.rect[1]);
		card.style.left = `${left}px`;
		card.style.top = `${top}px`;
		card.querySelector(".del").addEventListener("click", async () => {
			pins = pins.filter((p) => p.localId !== pin.localId);
			await savePins();
			renderMarkers();
			refreshHint();
			card.remove();
		});
		card.querySelector(".close").addEventListener("click", () => card.remove());
		el.markers.appendChild(card);
	}

	// ---- pin creation --------------------------------------------------------------------------------------------
	function openEditor(descriptor, mode) {
		ensureUi();
		closeEditor();
		const docRect = [
			Math.round(descriptor.rect[0] + window.scrollX),
			Math.round(descriptor.rect[1] + window.scrollY),
			Math.round(descriptor.rect[2]),
			Math.round(descriptor.rect[3]),
		];
		const draft = {
			localId: crypto.randomUUID(),
			seq: pinSeq++,
			mode,
			comment: "",
			selector: descriptor.selector,
			role: descriptor.role,
			name: descriptor.name,
			rect: docRect,
		};
		const panel = document.createElement("div");
		panel.className = "editor";
		panel.innerHTML = `
			<textarea placeholder="What should change here?  (Enter saves, Shift+Enter new line, Esc cancels)"></textarea>
			<div class="row"><span class="what"></span><span><button class="ghost cancel">Cancel</button> <button class="save">Save</button></span></div>
		`;
		panel.querySelector(".what").textContent =
			mode === "region"
				? `region ${docRect[2]}×${docRect[3]}`
				: `${descriptor.role}${descriptor.name ? ` "${descriptor.name}"` : ""}`;
		const [left, top] = clampToViewport(descriptor.rect[0], descriptor.rect[1] + descriptor.rect[3] + 10);
		panel.style.left = `${left}px`;
		panel.style.top = `${top}px`;
		const textarea = panel.querySelector("textarea");
		panel.addEventListener("mousedown", (e) => e.stopPropagation());
		panel.addEventListener("click", (e) => e.stopPropagation());
		const finish = async (save) => {
			const text = textarea.value.trim();
			closeEditor();
			if (!save || !text) return;
			draft.comment = text;
			pins.push(draft);
			await savePins();
			renderMarkers();
			refreshHint();
			toast("Pin saved. Press Send to deliver it to Pi Roam.");
		};
		panel.querySelector(".save").addEventListener("click", () => finish(true));
		panel.querySelector(".cancel").addEventListener("click", () => finish(false));
		textarea.addEventListener("keydown", (e) => {
			e.stopPropagation();
			if (e.key === "Enter" && !e.shiftKey) {
				e.preventDefault();
				finish(true);
			} else if (e.key === "Escape") {
				e.preventDefault();
				finish(false);
			}
		});
		el.box.style.display = "none";
		el.label.style.display = "none";
		el.markers.appendChild(panel);
		editor = { draft, node: panel };
		textarea.focus();
	}

	function closeEditor() {
		if (editor?.node) editor.node.remove();
		editor = null;
	}

	// ---- sending & syncing ---------------------------------------------------------------------------------------
	async function sendUnsent() {
		const drafts = pins.filter((p) => !p.serverId);
		if (drafts.length === 0) return;
		const viewport = [window.innerWidth, window.innerHeight];
		const dpr = window.devicePixelRatio || 1;
		const payload = drafts.map((p) => ({
			localId: p.localId,
			mode: p.mode,
			comment: p.comment,
			selector: p.selector,
			role: p.role,
			name: p.name,
			rectDoc: p.rect,
			viewportRect: [p.rect[0] - window.scrollX, p.rect[1] - window.scrollY, p.rect[2], p.rect[3]],
		}));
		toast("Sending to Pi Roam…", 1500);
		const answer = await runtimeSend({
			type: "annotator.send",
			origin: location.origin,
			url: location.href,
			path: location.pathname,
			viewport,
			dpr,
			pins: payload,
		});
		if (!answer?.ok) {
			toast(`Not sent: ${answer?.error ?? "unknown error"}`, 6000);
			return;
		}
		for (const pin of drafts) {
			const result = answer.results?.[pin.localId];
			if (result?.serverId) {
				pin.serverId = result.serverId;
				pin.status = result.status || "open";
			}
		}
		await savePins();
		renderMarkers();
		refreshHint();
		if (answer.delivered) {
			toast(`Sent to session "${answer.sessionName || "bound session"}".`);
			startSync();
		} else {
			toast(`Stored in Pi Roam, but not delivered: ${answer.reason || "no session bound for this site"}`, 6000);
		}
	}

	async function syncNow() {
		const sent = pins.filter((p) => p.serverId);
		if (sent.length === 0) return;
		const answer = await runtimeSend({
			type: "annotator.sync",
			origin: location.origin,
			pinIds: sent.map((p) => p.serverId),
		});
		if (!answer?.ok) return;
		binding = answer.binding ?? null;
		for (const pin of sent) {
			const status = answer.statuses?.[pin.serverId];
			if (status === null || status === undefined) continue;
			const changed = pin.status !== status.status || pin.resolution !== status.resolution;
			pin.status = status.status;
			if (status.resolution !== undefined) pin.resolution = status.resolution;
			if (changed) renderMarkers();
		}
		refreshHint();
	}

	function startSync() {
		if (syncTimer) return;
		syncTimer = setInterval(() => {
			if (!active && !document.hidden) return;
			syncNow();
		}, 3000);
	}

	// ---- events --------------------------------------------------------------------------------------------------
	function setActive(on) {
		if (on === active) return;
		active = on;
		if (on) {
			ensureUi();
			el.hint.classList.add("on");
			document.documentElement.style.cursor = "crosshair";
			renderMarkers();
			refreshHint();
			if (pins.some((p) => p.serverId)) startSync();
			syncNow();
		} else {
			closeEditor();
			closeCardOrEditor();
			if (el.hint) el.hint.classList.remove("on");
			if (el.box) el.box.style.display = "none";
			if (el.label) el.label.style.display = "none";
			document.documentElement.style.cursor = "";
			drag = null;
		}
	}

	function showHighlight(rect, text, region) {
		ensureUi();
		el.box.className = region ? "box region" : "box";
		el.box.style.display = "block";
		el.box.style.left = `${rect[0] + window.scrollX}px`;
		el.box.style.top = `${rect[1] + window.scrollY}px`;
		el.box.style.width = `${rect[2]}px`;
		el.box.style.height = `${rect[3]}px`;
		el.label.style.display = "block";
		el.label.style.left = `${rect[0] + window.scrollX}px`;
		el.label.style.top = `${rect[1] + window.scrollY}px`;
		el.label.textContent = text;
	}

	function onMove(event) {
		if (!active || editor) return;
		if (isOurUi(event)) return;
		if (drag) {
			drag.x = event.clientX;
			drag.y = event.clientY;
			const x = Math.min(drag.x0, drag.x);
			const y = Math.min(drag.y0, drag.y);
			const w = Math.abs(drag.x - drag.x0);
			const h = Math.abs(drag.y - drag.y0);
			showHighlight([x, y, w, h], `region ${Math.round(w)}×${Math.round(h)}`, true);
			return;
		}
		const descriptor = describeAt(event.clientX, event.clientY);
		if (!descriptor) {
			el.box.style.display = "none";
			el.label.style.display = "none";
			return;
		}
		const text = `${descriptor.role}${descriptor.name ? ` "${descriptor.name}"` : ""} · ${Math.round(descriptor.rect[2])}×${Math.round(descriptor.rect[3])}`;
		showHighlight(descriptor.rect, text, false);
	}

	function onDown(event) {
		if (!active || event.button !== 0) return;
		if (editor || isOurUi(event)) return;
		event.preventDefault();
		event.stopPropagation();
		closeCardOrEditor();
		drag = { x0: event.clientX, y0: event.clientY, x: event.clientX, y: event.clientY };
	}

	async function onUp(event) {
		if (!active || !drag || event.button !== 0) return;
		if (isOurUi(event)) return;
		event.preventDefault();
		event.stopPropagation();
		const started = drag;
		drag = null;
		const dx = Math.abs(event.clientX - started.x0);
		const dy = Math.abs(event.clientY - started.y0);
		if (dx < 6 && dy < 6) {
			const descriptor = describeAt(event.clientX, event.clientY);
			if (descriptor) openEditor(descriptor, "element");
			return;
		}
		const x = Math.min(started.x0, event.clientX);
		const y = Math.min(started.y0, event.clientY);
		const w = Math.abs(event.clientX - started.x0);
		const h = Math.abs(event.clientY - started.y0);
		if (w < 4 || h < 4) return;
		openEditor({ rect: [x, y, w, h], selector: "", role: "", name: "" }, "region");
	}

	function swallow(event) {
		if (!active) return;
		if (isOurUi(event)) return;
		if (editor) return;
		if (event.type === "click" || event.type === "dblclick" || event.type === "contextmenu") {
			event.preventDefault();
			event.stopPropagation();
		}
	}

	function onKey(event) {
		if (event.altKey && event.shiftKey && (event.code === "KeyA" || event.key === "a" || event.key === "A")) {
			event.preventDefault();
			event.stopPropagation();
			setActive(!active);
			return;
		}
		if (active && event.key === "Escape" && !editor) {
			event.preventDefault();
			setActive(false);
		}
	}

	window.addEventListener("keydown", onKey, true);
	window.addEventListener("mousemove", onMove, true);
	window.addEventListener("mousedown", onDown, true);
	window.addEventListener("mouseup", onUp, true);
	window.addEventListener("click", swallow, true);
	window.addEventListener("dblclick", swallow, true);
	window.addEventListener("contextmenu", swallow, true);

	// Messages from the popup: toggle annotate mode on this tab.
	chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
		if (message?.type === "annotator.toggle") {
			setActive(!active);
			sendResponse({ ok: true, active });
			return undefined;
		}
		if (message?.type === "annotator.state") {
			sendResponse({
				ok: true,
				active,
				pins: pins.length,
				unsent: pins.filter((p) => !p.serverId).length,
				binding,
			});
			return undefined;
		}
		return undefined;
	});

	loadPins().then(() => {
		// Pins survive reloads: mark them on the page once the user is on it (when annotate mode is on).
	});
})();
