// Pi Roam Website Annotator — background script (MV3 service worker in Chrome, event page in Firefox).
// It owns the two things a content script cannot do: capturing the visible tab (which includes WebGPU/canvas
// pixels) and talking to the Pi Roam plugin's bridge routes with the stored token.

const DEFAULT_SERVER = "https://roam.ainger.cloud";

/** Reads `{ serverUrl, token }` from local storage with defaults. */
function settings() {
	return new Promise((resolve) => {
		chrome.storage.local.get({ serverUrl: DEFAULT_SERVER, token: "" }, (value) => resolve(value));
	});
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
	const scale = bitmap.width / vw; // captured pixels per CSS pixel (device pixel ratio, usually `dpr`)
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

/** Captures the sender tab once, crops each pin and sends the batch to Pi Roam. */
async function handleSend(msg, sender) {
	const { serverUrl, token } = await settings();
	if (!token)
		return { ok: false, error: "No token yet: copy it from Pi Roam (annotator bridge info) into the popup." };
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
		const answer = await postJson(`${serverUrl.replace(/\/$/, "")}/x/olly.annotator/pins`, {
			token,
			batchId: crypto.randomUUID(),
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

/** Asks Pi Roam for the site's binding and the status of the pins given. */
async function handleSync(msg) {
	const { serverUrl, token } = await settings();
	if (!token) return { ok: false, error: "No token set." };
	const answer = await postJson(`${serverUrl.replace(/\/$/, "")}/x/olly.annotator/sync`, {
		token,
		origin: msg.origin,
		pinIds: Array.isArray(msg.pinIds) ? msg.pinIds : [],
	});
	if (!answer.ok) return answer;
	return { ok: true, binding: answer.binding ?? null, statuses: answer.statuses ?? {} };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
	if (msg?.type === "annotator.send") {
		handleSend(msg, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
		return true;
	}
	if (msg?.type === "annotator.sync") {
		handleSync(msg).then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
		return true;
	}
	return undefined;
});
