// Pi Roam Website Annotator — background script (MV3 service worker in Chrome, event page in Firefox).
// It owns what a content script cannot do: capturing the visible tab (which includes WebGPU/canvas pixels), giving each
// browser tab a random token for this browser session (tab bindings in Pi are keyed by it), and talking to the Pi Roam
// plugin's bridge routes with the stored token.

const DEFAULT_SERVER = "https://roam.ainger.cloud";

/** Reads `{ serverUrl, token }` from local storage with defaults. */
function settings() {
	return new Promise((resolve) => {
		chrome.storage.local.get({ serverUrl: DEFAULT_SERVER, token: "" }, (value) => resolve(value));
	});
}

/** `chrome.storage.session` (in memory, for the browser session; Chrome 102+, Firefox 115+). */
const sessionGet = (key) => new Promise((resolve) => chrome.storage.session.get(key, (value) => resolve(value ?? {})));
const sessionSet = (obj) => new Promise((resolve) => chrome.storage.session.set(obj, () => resolve()));

/** The random token of `tabId` for this browser session: made once, kept in `storage.session`. */
async function tabToken(tabId) {
	if (tabId === undefined || tabId === null) return "";
	const got = await sessionGet("tabTokens");
	const tokens = got.tabTokens && typeof got.tabTokens === "object" ? got.tabTokens : {};
	let token = tokens[String(tabId)];
	if (!token) {
		token = crypto.randomUUID();
		tokens[String(tabId)] = token;
		await sessionSet({ tabTokens: tokens });
	}
	return token;
}

async function forgetTab(tabId) {
	const got = await sessionGet("tabTokens");
	const tokens = got.tabTokens && typeof got.tabTokens === "object" ? got.tabTokens : {};
	const token = tokens[String(tabId)];
	if (!token) return "";
	delete tokens[String(tabId)];
	await sessionSet({ tabTokens: tokens });
	return token;
}

/** POSTs `body` as JSON; answers the parsed JSON answer or `{ ok: false, error }`. */
async function postJson(url, body) {
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		const text = await res.text();
		let json;
		try {
			json = JSON.parse(text);
		} catch {
			return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
		}
		if (!res.ok || json.ok === false) {
			return { ok: false, status: res.status, error: json.error || `HTTP ${res.status}` };
		}
		return json;
	} catch (error) {
		return { ok: false, error: `cannot reach ${url}: ${error?.message ?? error}` };
	}
}

async function post(url, body) {
	const { serverUrl, token } = await settings();
	if (!token)
		return { ok: false, error: "No token yet: copy it from Pi Roam (annotator bridge info) into the popup." };
	return postJson(`${serverUrl.replace(/\/$/, "")}${url}`, { ...body, token });
}

/** `dataUrl` as an ImageBitmap. */
async function bitmapOf(dataUrl) {
	const blob = await (await fetch(dataUrl)).blob();
	return createImageBitmap(blob);
}

/** Base64 of a binary buffer without FileReader (not in a service worker). */
function base64Of(buffer) {
	const bytes = new Uint8Array(buffer);
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}

/**
 * Crops a region of the viewport (CSS pixels `[x, y, w, h]`, a little padding around it) out of the captured tab
 * bitmap as a JPEG data URL, scaled down until it fits the size budget.
 */
async function cropToJpeg(bitmap, viewportRect, viewport) {
	const vw = Math.max(1, viewport[0] || 1);
	const vh = Math.max(1, viewport[1] || 1);
	const scale = bitmap.width / vw; // captured pixels per CSS pixel (device pixel ratio, usually)
	const pad = 6;
	const x = Math.max(0, Math.min(vw - 1, viewportRect[0] - pad));
	const y = Math.max(0, Math.min(vh - 1, viewportRect[1] - pad));
	const right = Math.max(x + 1, Math.min(vw, viewportRect[0] + viewportRect[2] + pad));
	const bottom = Math.max(y + 1, Math.min(vh, viewportRect[1] + viewportRect[3] + pad));
	const sx = Math.round(x * scale);
	const sy = Math.round(y * scale);
	const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round((right - x) * scale)));
	const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round((bottom - y) * scale)));
	let outW = Math.min(1000, sw);
	let outH = Math.max(1, Math.round((sh * outW) / sw));
	let quality = 0.78;
	for (let attempt = 0; attempt < 4; attempt++) {
		const canvas = new OffscreenCanvas(outW, outH);
		const ctx = canvas.getContext("2d");
		ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH);
		const blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
		if (blob.size <= 600_000 || attempt === 3) {
			if (blob.size === 0) throw new Error("empty screenshot");
			return `data:image/jpeg;base64,${base64Of(await blob.arrayBuffer())}`;
		}
		quality = Math.max(0.35, quality - 0.12);
		outW = Math.round(outW * 0.75);
		outH = Math.max(1, Math.round(outH * 0.75));
	}
	throw new Error("screenshot too large");
}

/** Captures the sender tab once, crops each pin and sends the batch to Pi Roam for the sender tab's binding. */
async function handleSend(msg, sender) {
	const tabId = sender.tab?.id;
	if (tabId === undefined) return { ok: false, error: "no sender tab" };
	const tab = await tabToken(tabId);
	const windowId = sender.tab?.windowId;
	let bitmap;
	try {
		const shot = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
		bitmap = await bitmapOf(shot);
	} catch (error) {
		return { ok: false, error: `cannot capture the tab: ${error?.message ?? error}` };
	}
	try {
		const pins = [];
		for (const pin of msg.pins) {
			let screenshot;
			try {
				screenshot = await cropToJpeg(bitmap, pin.viewportRect, msg.viewport);
			} catch {
				screenshot = undefined;
			}
			pins.push({
				mode: pin.mode,
				comment: pin.comment,
				selector: pin.selector,
				role: pin.role,
				name: pin.name,
				rect: pin.rectDoc,
				...(screenshot === undefined ? {} : { screenshot }),
			});
		}
		const answer = await post("/x/olly.annotator/pins", {
			batchId: crypto.randomUUID(),
			tab,
			origin: msg.origin,
			url: msg.url,
			path: msg.path,
			viewport: msg.viewport,
			dpr: msg.dpr,
			pins,
		});
		if (!answer.ok) return { ok: false, error: answer.error || "Pi Roam refused the batch" };
		const results = {};
		const ids = Array.isArray(answer.pins) ? answer.pins.map((p) => p.id) : [];
		msg.pins.forEach((pin, index) => {
			results[pin.localId] = ids[index] ? { serverId: ids[index], status: "open" } : { error: "not stored" };
		});
		return {
			ok: true,
			results,
			delivered: answer.delivered === true,
			reason: answer.reason || "",
			sessionName: answer.sessionName || "",
			session: answer.session || "",
		};
	} finally {
		if (bitmap?.close) bitmap.close();
	}
}

/** Asks Pi Roam for the tab's binding and the status of the pins given. */
async function handleSync(msg, sender) {
	const tabId = msg.tabId ?? sender.tab?.id;
	if (tabId === undefined) return { ok: false, error: "no tab" };
	const tab = await tabToken(tabId);
	const answer = await post("/x/olly.annotator/sync", {
		tab,
		pinIds: Array.isArray(msg.pinIds) ? msg.pinIds : [],
	});
	if (!answer.ok) return answer;
	return { ok: true, tab, binding: answer.binding ?? null, statuses: answer.statuses ?? {} };
}

/** `annotator.sessions`: the sessions a tab may be bound to. */
async function handleSessions() {
	const answer = await post("/x/olly.annotator/sessions", {});
	if (!answer.ok) return answer;
	return { ok: true, sessions: Array.isArray(answer.sessions) ? answer.sessions : [] };
}

/** `annotator.bindTab`: binds the tab to `session` (`null`: unbinds it). */
async function handleBindTab(msg) {
	if (msg.tabId === undefined) return { ok: false, error: "no tab" };
	const tab = await tabToken(msg.tabId);
	if (msg.session === null || msg.session === undefined || msg.session === "") {
		const answer = await post("/x/olly.annotator/unbind-tab", { tab });
		if (!answer.ok) return answer;
		return { ok: true, tab, binding: null };
	}
	const answer = await post("/x/olly.annotator/bind-tab", { tab, session: msg.session });
	if (!answer.ok) return answer;
	return { ok: true, tab, binding: answer.binding ?? null };
}

/** A tab closed: forget its token and remove its binding in Pi. */
async function tabClosed(tabId) {
	const removed = await forgetTab(tabId);
	if (!removed) return;
	await post("/x/olly.annotator/unbind-tab", { tab: removed });
}

// Tabs closing drop their bindings; a tab replaced in place (Chrome's prerender swap) keeps its token.
chrome.tabs.onRemoved.addListener((tabId) => {
	tabClosed(tabId).catch(() => {});
});
if (chrome.tabs.onReplaced) {
	chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
		(async () => {
			const got = await sessionGet("tabTokens");
			const tokens = got.tabTokens && typeof got.tabTokens === "object" ? got.tabTokens : {};
			const token = tokens[String(removedTabId)];
			if (!token) return;
			delete tokens[String(removedTabId)];
			tokens[String(addedTabId)] = token;
			await sessionSet({ tabTokens: tokens });
		})().catch(() => {});
	});
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
	if (msg?.type === "annotator.send") {
		handleSend(msg, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
		return true;
	}
	if (msg?.type === "annotator.sync") {
		handleSync(msg, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
		return true;
	}
	if (msg?.type === "annotator.sessions") {
		handleSessions().then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
		return true;
	}
	if (msg?.type === "annotator.bindTab") {
		handleBindTab(msg).then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
		return true;
	}
	if (msg?.type === "annotator.tabState") {
		handleSync({ tabId: msg.tabId, pinIds: [] }, sender).then(sendResponse, (error) =>
			sendResponse({ ok: false, error: String(error) }),
		);
		return true;
	}
	return undefined;
});
