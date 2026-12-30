// The popup: pick the Pi Roam session this browser tab sends feedback to (a tab binding, kept until the tab closes),
// toggle annotate mode on the tab, and edit the connection (Pi Roam address + bridge token).

const DEFAULT_SERVER = "https://roam.ainger.cloud";
const $ = (id) => document.getElementById(id);

const storageGet = (keys) => new Promise((resolve) => chrome.storage.local.get(keys, (v) => resolve(v ?? {})));
const storageSet = (obj) => new Promise((resolve) => chrome.storage.local.set(obj, () => resolve()));
const background = (message) =>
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

function say(text, kind) {
	const node = $("binding");
	node.textContent = text;
	node.className = `status${kind ? ` ${kind}` : ""}`;
}

async function activeTab() {
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	return tab;
}

async function loadSettings() {
	const { serverUrl, token } = await storageGet({ serverUrl: DEFAULT_SERVER, token: "" });
	$("server").value = serverUrl || DEFAULT_SERVER;
	$("token").value = token || "";
	// Open the connection section when it still needs setting up.
	if (!token) $("connection").open = true;
}

async function saveSettings() {
	const serverUrl = ($("server").value || DEFAULT_SERVER).trim().replace(/\/$/, "");
	const token = $("token").value.trim();
	await storageSet({ serverUrl, token });
	await refresh();
}

/** Fills the session picker (grouped by project) and shows this tab's binding. */
async function refresh() {
	const select = $("session");
	select.disabled = true;
	say("Loading…");
	const tab = await activeTab();
	if (!tab?.id) {
		say("No active tab.", "err");
		return;
	}
	const [sessionsAnswer, stateAnswer] = await Promise.all([
		background({ type: "annotator.sessions" }),
		background({ type: "annotator.tabState", tabId: tab.id }),
	]);
	if (!sessionsAnswer.ok) {
		select.innerHTML = '<option value="">Sessions unavailable</option>';
		say(`${sessionsAnswer.error || "Cannot reach Pi Roam"}`, "err");
		if (String(sessionsAnswer.error || "").includes("No token")) $("connection").open = true;
		return;
	}
	const binding = stateAnswer.ok ? stateAnswer.binding : null;
	const sessions = Array.isArray(sessionsAnswer.sessions) ? sessionsAnswer.sessions : [];
	select.textContent = "";
	const placeholder = document.createElement("option");
	placeholder.value = "";
	placeholder.textContent = "Not bound — choose a session…";
	select.appendChild(placeholder);
	const groups = new Map();
	for (const session of sessions) {
		const key = session.project || "Other sessions";
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(session);
	}
	for (const [project, rows] of groups) {
		const group = document.createElement("optgroup");
		group.label = project;
		for (const session of rows) {
			const option = document.createElement("option");
			option.value = session.session;
			option.textContent = `${session.name}${session.attention === "working" ? " · working" : ""}`;
			group.appendChild(option);
		}
		select.appendChild(group);
	}
	select.value = binding?.session ?? "";
	if (select.value !== (binding?.session ?? "")) {
		// The bound session is gone (archived or closed): show as unbound.
		select.value = "";
	}
	select.disabled = false;
	if (binding) {
		say(
			`This tab → session “${binding.sessionName || binding.session}”\nOnly this tab: other tabs stay unbound or use their own session.`,
			"ok",
		);
	} else if (stateAnswer.ok) {
		say("This tab isn’t bound. Pick a session above and annotations will be delivered to its agent.", "");
	} else {
		say(stateAnswer.error || "Could not read this tab’s binding.", "err");
	}
}

async function bindSelected() {
	const tab = await activeTab();
	if (!tab?.id) return;
	const select = $("session");
	const session = select.value || null;
	select.disabled = true;
	const answer = await background({ type: "annotator.bindTab", tabId: tab.id, session });
	if (!answer.ok) {
		say(answer.error || "Could not change the binding.", "err");
		select.disabled = false;
		return;
	}
	if (answer.binding) {
		say(
			`This tab → session “${answer.binding.sessionName || answer.binding.session}”\nOnly this tab: other tabs stay unbound or use their own session.`,
			"ok",
		);
	} else {
		say("This tab is unbound now.", "");
	}
	select.disabled = false;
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

$("save").addEventListener("click", saveSettings);
$("refresh").addEventListener("click", refresh);
$("session").addEventListener("change", bindSelected);
$("annotate").addEventListener("click", toggleAnnotate);
loadSettings().then(refresh);
