// Pi Roam Website Annotator — content script.
// Alt+Shift+A toggles annotate mode: click an element or drag a box, type what should change, and Send puts the pins
// into the Pi Roam session the site is bound to (through the background script: screenshot crop + HTTP).
// Pins are kept per URL path in extension storage; their status (open / fixed / dismissed) comes back from Pi Roam
// and shows on the pins. The overlay lives in a closed shadow root of a fixed, viewport-sized host that is created on
// entry and removed whole on exit — nothing is left in the page.

(() => {
	if (window.__piAnnotatorLoaded) return;
	window.__piAnnotatorLoaded = true;

	const HOST_ID = "pi-roam-annotator-host";
	const PAGE_KEY = () => `pins:${location.origin}${location.pathname}`;

	// ---- state ---------------------------------------------------------------------------------------------------
	let active = false;
	let pins = [];
	let pinSeq = 0;
	let drag = null; // { x0, y0, x, y } viewport CSS px
	let editor = null; // { draft, node }
	let host = null; // the fixed overlay host in the page
	let root = null; // its closed shadow root
	let el = {}; // named overlay elements
	let toastTimer = null;
	let syncTimer = null;
	let scrollFrame = 0;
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
		if (!root) return false;
		const path = event.composedPath ? event.composedPath() : [];
		return path.includes(host);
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
		return { rect: [rect.left, rect.top, rect.width, rect.height], selector, role, name };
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
		return { rect: [rect.left, rect.top, rect.width, rect.height], selector: cssPath(node), role, name };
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
	const STYLES = `
		:host { all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; }
		.pa-root {
			all: initial; position: absolute; inset: 0; pointer-events: none;
			font-family: "Niphra Sans", "Helvetica Neue", Arial, sans-serif;
			font-size: 13px; line-height: 1.43; color: #ffffff; text-align: left; direction: ltr;
			color-scheme: dark; -webkit-font-smoothing: antialiased;
			--p-surface: oklch(20.1% 0 0);
			--p-fill-secondary: oklch(30.15% 0 0);
			--p-fill-secondary-hover: oklch(32.94% 0 0);
			--p-text-secondary: oklch(74.2% 0 0);
			--p-text-quiet: oklch(56.88% 0 0);
			--p-edge: oklch(97.31% 0 0 / 0.12);
			--p-blue: oklch(48.15% 0.075 231.49);
			--p-blue-hover: oklch(51.65% 0.0828 231.49);
			--p-blue-text: oklch(65.56% 0.0959 231.49);
			--p-green: oklch(56.88% 0.1026 158.68);
			--p-green-text: oklch(65.56% 0.1101 158.68);
			--p-red-text: oklch(65.56% 0.1795 25);
			--p-yellow-text: oklch(65.56% 0.1325 82.36);
			--p-violet-text: oklch(65.56% 0.1426 295);
			--p-radius-s: 3px;
			--p-radius-m: 6px;
		}
		.pa-root *, .pa-root *::before, .pa-root *::after { box-sizing: border-box; }
		.pa-root button, .pa-root textarea { font: inherit; color: inherit; margin: 0; }

		.hint {
			position: fixed; top: 10px; left: 50%; transform: translateX(-50%);
			display: none; align-items: center; gap: 8px; max-width: min(94vw, 720px);
			padding: 5px 6px 5px 10px; background: var(--p-surface);
			border: 1px solid var(--p-edge); border-radius: var(--p-radius-m);
			pointer-events: auto; white-space: nowrap;
		}
		.hint.on { display: flex; }
		.hint .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--p-blue-text); flex: none; }
		.hint .msg { font-weight: 600; letter-spacing: 0.01em; }
		.hint .sub { color: var(--p-text-secondary); overflow: hidden; text-overflow: ellipsis; max-width: 34vw; font-size: 12px; }
		.hint .spacer { width: 4px; flex: 1; }
		.hint button {
			appearance: none; -webkit-appearance: none; border: 0; border-radius: var(--p-radius-s);
			padding: 4px 11px; font-size: 12px; font-weight: 600; cursor: pointer;
			background: var(--p-blue); color: #ffffff; line-height: 1.4;
		}
		.hint button:hover { background: var(--p-blue-hover); }
		.hint button.ghost { background: var(--p-fill-secondary); color: #ffffff; }
		.hint button.ghost:hover { background: var(--p-fill-secondary-hover); }
		.hint button:disabled { opacity: 0.45; cursor: default; }
		.hint button:disabled:hover { background: var(--p-blue); }

		.box { position: absolute; border: 2px solid var(--p-blue-text); background: oklch(65.56% 0.0959 231.49 / 0.1); border-radius: var(--p-radius-s); pointer-events: none; display: none; }
		.box.region { border-color: var(--p-violet-text); background: oklch(65.56% 0.1426 295 / 0.1); }
		.label {
			position: absolute; background: var(--p-surface); border: 1px solid var(--p-edge);
			color: var(--p-text-secondary); font-size: 12px; padding: 2px 7px; border-radius: var(--p-radius-s); pointer-events: none; display: none;
			white-space: nowrap; max-width: min(60vw, 480px); overflow: hidden; text-overflow: ellipsis;
		}

		.marker {
			position: absolute; transform: translate(-50%, -50%); min-width: 20px; height: 20px; padding: 0 5px;
			border-radius: var(--p-radius-s); display: inline-flex; align-items: center; justify-content: center;
			color: #ffffff; font-weight: 700; font-size: 11px; line-height: 1; cursor: pointer; pointer-events: auto;
			border: 1px solid oklch(97.31% 0 0 / 0.35); user-select: none;
		}
		.marker.draft { background: oklch(48.15% 0.0971 82.36); }
		.marker.open { background: oklch(48.15% 0.075 231.49); }
		.marker.fixed { background: oklch(48.15% 0.0826 158.68); }
		.marker.dismissed { background: oklch(48.15% 0 0); }

		.editor, .card {
			position: absolute; width: min(320px, calc(100vw - 16px)); background: var(--p-surface);
			border: 1px solid var(--p-edge); border-radius: var(--p-radius-m); padding: 10px;
			pointer-events: auto; color: #ffffff;
		}
		.editor .head, .card .head {
			display: flex; align-items: center; justify-content: space-between; gap: 8px;
			margin-bottom: 8px; font-size: 12px; color: var(--p-text-secondary); min-width: 0;
		}
		.editor .what { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; font-weight: 600; color: #ffffff; }
		.editor .how { flex: none; color: var(--p-text-quiet); }
		.editor textarea {
			display: block; width: 100%; min-height: 64px; resize: vertical; appearance: none; -webkit-appearance: none;
			background: var(--p-fill-secondary); color: #ffffff; border: 1px solid var(--p-edge);
			border-radius: var(--p-radius-s); padding: 7px 8px; line-height: 1.43; outline: none;
		}
		.editor textarea::placeholder { color: var(--p-text-quiet); opacity: 1; }
		.editor textarea:focus { border-color: var(--p-blue-text); }
		.editor .row, .card .row { display: flex; justify-content: flex-end; align-items: center; gap: 6px; margin-top: 8px; }

		.pa-root button.primary, .pa-root button.ghost {
			appearance: none; -webkit-appearance: none; border: 0; border-radius: var(--p-radius-s); padding: 5px 12px;
			font-size: 12px; font-weight: 600; cursor: pointer; line-height: 1.4;
		}
		.pa-root button.primary { background: var(--p-blue); color: #ffffff; }
		.pa-root button.primary:hover { background: var(--p-blue-hover); }
		.pa-root button.ghost { background: var(--p-fill-secondary); color: #ffffff; }
		.pa-root button.ghost:hover { background: var(--p-fill-secondary-hover); }
		.pa-root button:focus-visible, .pa-root textarea:focus-visible { outline: 2px solid var(--p-blue-text); outline-offset: 1px; }

		.card .title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; font-weight: 600; color: #ffffff; }
		.card .badge { flex: none; padding: 1px 6px; border-radius: var(--p-radius-s); font-weight: 600; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.03em; background: var(--p-fill-secondary); }
		.badge.draft { color: var(--p-yellow-text); }
		.badge.open { color: var(--p-blue-text); }
		.badge.fixed { color: var(--p-green-text); }
		.badge.dismissed { color: var(--p-text-secondary); }
		.card .comment { margin: 0 0 6px; white-space: pre-wrap; word-break: break-word; color: #ffffff; }
		.card .meta { color: var(--p-text-secondary); font-size: 12px; word-break: break-word; }
		.card .meta + .meta { margin-top: 2px; }

		.toast {
			position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%); max-width: min(82vw, 540px);
			background: var(--p-surface); border: 1px solid var(--p-edge); color: #ffffff;
			border-radius: var(--p-radius-m); padding: 7px 12px; font-size: 12px;
			display: none; pointer-events: none; text-align: center;
		}
	`;

	function ensureUi() {
		if (root) return;
		host = document.createElement("div");
		host.id = HOST_ID;
		host.setAttribute("aria-hidden", "true");
		host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
		(document.body ?? document.documentElement).appendChild(host);
		root = host.attachShadow({ mode: "closed" });
		root.innerHTML = `
			<style>${STYLES}</style>
			<div class="pa-root">
				<div class="hint">
					<span class="dot"></span>
					<span class="msg">Annotate</span>
					<span class="sub">Click an element, or drag a box over a region</span>
					<span class="spacer"></span>
					<button class="send" disabled>Send</button>
					<button class="ghost exit">Exit</button>
				</div>
				<div class="box"></div>
				<div class="label"></div>
				<div class="markers"></div>
				<div class="toast"></div>
			</div>
		`;
		el = {
			hint: root.querySelector(".hint"),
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

	/** Removes the overlay from the page whole: nothing of it stays after annotate mode ends. */
	function destroyUi() {
		if (host?.parentNode) host.parentNode.removeChild(host);
		host = null;
		root = null;
		el = {};
		editor = null;
		drag = null;
		toastTimer && clearTimeout(toastTimer);
		toastTimer = null;
	}

	function toast(text, ms = 3500) {
		if (!root) return;
		el.toast.textContent = text;
		el.toast.style.display = "block";
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => {
			if (el.toast) el.toast.style.display = "none";
		}, ms);
	}

	function refreshHint() {
		if (!root) return;
		const unsent = pins.filter((p) => !p.serverId).length;
		el.send.textContent = unsent > 0 ? `Send ${unsent}` : "Send";
		el.send.disabled = unsent === 0;
		const bound = binding?.sessionName
			? `→ session "${binding.sessionName}" (this tab)`
			: binding === null && pins.some((p) => p.serverId)
				? "this tab isn't bound — pick a session in the popup"
				: "";
		el.hintSub.textContent = bound ? `${bound}` : "Click an element, or drag a box over a region";
	}

	/** Clamps a box of `w`×`h` CSS pixels inside the viewport (viewport coordinates, 8 px margin). */
	function clampViewport(x, y, w, h) {
		const maxLeft = Math.max(8, window.innerWidth - w - 8);
		const maxTop = Math.max(8, window.innerHeight - h - 8);
		return [Math.min(Math.max(8, x), maxLeft), Math.min(Math.max(8, y), maxTop)];
	}

	/** A pin's rectangle in viewport coordinates now (pins store document coordinates). */
	function viewportRect(pin) {
		return [pin.rect[0] - window.scrollX, pin.rect[1] - window.scrollY, pin.rect[2], pin.rect[3]];
	}

	function renderMarkers() {
		if (!root) return;
		el.markers.textContent = "";
		for (const pin of pins) {
			const status = pin.serverId ? pin.status || "open" : "draft";
			const rect = viewportRect(pin);
			const node = document.createElement("div");
			node.className = `marker ${status}`;
			node.textContent = status === "fixed" ? "✓" : status === "dismissed" ? "×" : String(pin.seq ?? "");
			node.style.left = `${rect[0] + rect[2] / 2}px`;
			node.style.top = `${rect[1] + rect[3] / 2}px`;
			node.title = pin.comment;
			node.addEventListener("click", (event) => {
				event.stopPropagation();
				openCard(pin);
			});
			el.markers.appendChild(node);
		}
	}

	function closeCardOrEditor() {
		for (const node of Array.from(el.markers?.querySelectorAll(".card") ?? [])) node.remove();
	}

	function openCard(pin) {
		closeCardOrEditor();
		if (!root) return;
		const status = pin.serverId ? pin.status || "open" : "draft";
		const title =
			pin.mode === "region"
				? `Region ${pin.rect[2]} × ${pin.rect[3]}`
				: `${pin.role || "element"}${pin.name ? ` "${pin.name}"` : ""}`;
		const badgeText = status === "draft" ? "not sent" : status;
		const card = document.createElement("div");
		card.className = "card";
		card.innerHTML = `
			<div class="head"><span class="title"></span><span class="badge"></span></div>
			<div class="comment"></div>
			<div class="meta detail"></div>
			<div class="row"><button class="ghost del">Delete</button><button class="primary close">Close</button></div>
		`;
		card.querySelector(".title").textContent = title;
		const badge = card.querySelector(".badge");
		badge.className = `badge ${status}`;
		badge.textContent = badgeText;
		card.querySelector(".comment").textContent = pin.comment;
		const detail = pin.resolution
			? `${status === "fixed" ? "Fixed" : "Dismissed"}: ${pin.resolution}`
			: pin.selector || "";
		const detailNode = card.querySelector(".detail");
		detailNode.textContent = detail;
		if (!detail) detailNode.remove();
		const rect = viewportRect(pin);
		const [left, top] = clampViewport(rect[0] + rect[2] / 2, rect[1] + rect[3] / 2 + 14, 320, 160);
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
		const what =
			mode === "region"
				? `Region ${docRect[2]} × ${docRect[3]}`
				: `${descriptor.role}${descriptor.name ? ` "${descriptor.name}"` : ""}`;
		const panel = document.createElement("div");
		panel.className = "editor";
		panel.innerHTML = `
			<div class="head"><span class="what"></span><span class="how">Enter saves · Esc cancels</span></div>
			<textarea placeholder="What should change here?"></textarea>
			<div class="row"><button class="ghost cancel">Cancel</button><button class="primary save">Save</button></div>
		`;
		panel.querySelector(".what").textContent = what;
		const [left, top] = clampViewport(descriptor.rect[0], descriptor.rect[1] + descriptor.rect[3] + 10, 320, 170);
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
			viewportRect: viewportRect(p),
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
			toast(
				`Stored in Pi Roam, but not delivered: ${answer.reason || "this tab is not bound — pick a session in the popup"}`,
				6000,
			);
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
			document.documentElement.style.cursor = "";
			destroyUi();
		}
	}

	function showHighlight(rect, text, region) {
		ensureUi();
		el.box.className = region ? "box region" : "box";
		el.box.style.display = "block";
		el.box.style.left = `${rect[0]}px`;
		el.box.style.top = `${rect[1]}px`;
		el.box.style.width = `${rect[2]}px`;
		el.box.style.height = `${rect[3]}px`;
		el.label.style.display = "block";
		el.label.textContent = text;
		const labelHeight = 24;
		const below = rect[1] + rect[3] + 6;
		const top = below + labelHeight <= window.innerHeight ? below : Math.max(6, rect[1] - labelHeight - 4);
		const [left] = clampViewport(rect[0] + 2, top, Math.min(480, window.innerWidth * 0.6), labelHeight);
		el.label.style.left = `${left}px`;
		el.label.style.top = `${top}px`;
	}

	function hideHighlight() {
		if (el.box) el.box.style.display = "none";
		if (el.label) el.label.style.display = "none";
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
			showHighlight([x, y, w, h], `Region ${Math.round(w)} × ${Math.round(h)}`, true);
			return;
		}
		const descriptor = describeAt(event.clientX, event.clientY);
		if (!descriptor) {
			hideHighlight();
			return;
		}
		const text = `${descriptor.role}${descriptor.name ? ` "${descriptor.name}"` : ""} · ${Math.round(descriptor.rect[2])}×${Math.round(descriptor.rect[3])}`;
		showHighlight(descriptor.rect, text, false);
	}

	function onDown(event) {
		if (!active || event.button !== 0) return;
		if (isOurUi(event)) return;
		event.preventDefault();
		event.stopPropagation();
		if (editor) {
			closeEditor();
			hideHighlight();
			return;
		}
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
		if (!active || isOurUi(event)) return;
		if (event.type === "click" || event.type === "dblclick" || event.type === "contextmenu") {
			event.preventDefault();
			event.stopPropagation();
		}
	}

	function swallowPointer(event) {
		if (!active || isOurUi(event)) return;
		event.stopPropagation();
	}

	function onKey(event) {
		if (event.altKey && event.shiftKey && (event.code === "KeyA" || event.key === "a" || event.key === "A")) {
			event.preventDefault();
			event.stopPropagation();
			setActive(!active);
			return;
		}
		if (!active || isOurUi(event)) return;
		if (event.key === "Escape" && !editor) {
			event.preventDefault();
			event.stopPropagation();
			setActive(false);
			return;
		}
		// While annotating the page, its own keyboard shortcuts stay quiet.
		event.stopPropagation();
	}

	function onScroll() {
		if (!active || scrollFrame) return;
		scrollFrame = requestAnimationFrame(() => {
			scrollFrame = 0;
			if (!active || !root) return;
			hideHighlight();
			renderMarkers();
		});
	}

	function onResize() {
		if (!active || !root) return;
		hideHighlight();
		renderMarkers();
	}

	window.addEventListener("keydown", onKey, true);
	window.addEventListener("mousemove", onMove, true);
	window.addEventListener("mousedown", onDown, true);
	window.addEventListener("mouseup", onUp, true);
	window.addEventListener("pointerdown", swallowPointer, true);
	window.addEventListener("pointerup", swallowPointer, true);
	window.addEventListener("click", swallow, true);
	window.addEventListener("dblclick", swallow, true);
	window.addEventListener("contextmenu", swallow, true);
	window.addEventListener("scroll", onScroll, true);
	window.addEventListener("resize", onResize, true);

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

	loadPins();
})();
