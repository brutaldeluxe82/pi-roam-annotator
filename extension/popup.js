// The popup: settings (Pi Roam address + bridge token), a connection test, the site's bound session, and a button to
// toggle annotate mode on the active tab.

const DEFAULT_SERVER = "https://roam.ainger.cloud";
const $ = (id) => document.getElementById(id);

const storageGet = (keys) => new Promise((resolve) => chrome.storage.local.get(keys, (v) => resolve(v ?? {})));
const storageSet = (obj) => new Promise((resolve) => chrome.storage.local.set(obj, () => resolve()));

function say(text, kind) {
	const node = $("status");
	node.textContent = text;
	node.className = kind || "";
}

async function activeTab() {
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	return tab;
}

async function load() {
	const { serverUrl, token } = await storageGet({ serverUrl: DEFAULT_SERVER, token: "" });
	$("server").value = serverUrl || DEFAULT_SERVER;
	$("token").value = token || "";
}

async function save() {
	const serverUrl = ($("server").value || DEFAULT_SERVER).trim().replace(/\/$/, "");
	const token = $("token").value.trim();
	await storageSet({ serverUrl, token });
	say("Saved.", "ok");
}

async function postJson(url, body) {
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const text = await res.text();
	try {
		return { ok: res.ok, status: res.status, ...JSON.parse(text) };
	} catch {
		return { ok: false, status: res.status, error: text.slice(0, 200) };
	}
}

async function testAndStatus() {
	const serverUrl = ($("server").value || DEFAULT_SERVER).trim().replace(/\/$/, "");
	const token = $("token").value.trim();
	if (!token) {
		say("No token yet: ask the agent for the bridge token (olly__annotator__bridge__info).", "err");
		return;
	}
	try {
		const ping = await fetch(`${serverUrl}/x/olly.annotator/ping`);
		const pong = await ping.json();
		if (!pong?.ok) throw new Error("ping failed");
		const tab = await activeTab();
		const url = tab?.url ? new URL(tab.url) : null;
		const lines = [`Connected to ${serverUrl}.`];
		if (url && (url.protocol === "http:" || url.protocol === "https:")) {
			const answer = await postJson(`${serverUrl}/x/olly.annotator/sync`, {
				token,
				origin: url.origin,
				pinIds: [],
			});
			if (!answer.ok) {
				say(`Pi Roam says: ${answer.error || `HTTP ${answer.status}`}`, "err");
				return;
			}
			const binding = answer.binding;
			lines.push(
				binding
					? `${url.origin} → session "${binding.sessionName || binding.session}"`
					: `${url.origin} is not bound to a session yet: in the session that should fix it, ask the agent to run the annotator bind tool.`,
			);
			const key = `pins:${url.origin}${url.pathname}`;
			const got = await storageGet(key);
			const pins = Array.isArray(got[key]) ? got[key] : [];
			if (pins.length > 0) {
				const unsent = pins.filter((p) => !p.serverId).length;
				const open = pins.filter((p) => p.serverId && p.status === "open").length;
				const fixed = pins.filter((p) => p.status === "fixed").length;
				lines.push(`This page: ${pins.length} pins (${unsent} unsent, ${open} open, ${fixed} fixed).`);
			}
		}
		say(lines.join("\n"), "ok");
	} catch (error) {
		say(`Cannot reach Pi Roam: ${error?.message ?? error}`, "err");
	}
}

async function toggleAnnotate() {
	const tab = await activeTab();
	if (!tab?.id) {
		say("No active tab.", "err");
		return;
	}
	try {
		const answer = await chrome.tabs.sendMessage(tab.id, { type: "annotator.toggle" });
		say(answer?.active ? "Annotate mode is ON: click an element or drag a box." : "Annotate mode is OFF.", "ok");
	} catch {
		say("This page cannot be annotated (browser pages cannot). Open your site and try again.", "err");
	}
}

$("save").addEventListener("click", save);
$("test").addEventListener("click", testAndStatus);
$("annotate").addEventListener("click", toggleAnnotate);
load();
