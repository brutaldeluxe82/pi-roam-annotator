// The popup: an fzf-like session picker that binds this browser tab to a Pi Roam session (a tab binding, kept until
// the tab closes), a button to toggle annotate mode here, and the connection settings (Pi Roam address + bridge token).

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

/** The picker's state. */
const state = {
	tabId: undefined,
	sessions: [],
	bound: null,
	query: "",
	active: 0,
	filtered: [],
};

// ---- fuzzy matching (fzf-like: subsequence with bonus for consecutive and word-start matches) ---------------------
const BOUNDARY = /[\s/._\-:]/;

function fuzzy(query, target) {
	const q = query.toLowerCase();
	const t = target.toLowerCase();
	if (q.length === 0) return { score: 0, positions: [] };
	const positions = [];
	let score = 0;
	let ti = 0;
	let last = -2;
	for (let qi = 0; qi < q.length; qi++) {
		const ch = q[qi];
		const idx = t.indexOf(ch, ti);
		if (idx === -1) return null;
		positions.push(idx);
		if (idx === last + 1) score += 4; // consecutive
		if (idx === 0 || BOUNDARY.test(t[idx - 1])) score += 3; // start of a word
		if (idx === last + 1 && (idx === 0 || BOUNDARY.test(t[idx - 1]))) score += 2; // consecutive at a word start
		score -= Math.min(idx - last - 1, 12) * 0.15; // gaps cost
		last = idx;
		ti = idx + 1;
	}
	score -= target.length * 0.01;
	return { score, positions };
}

// ---- rendering ----------------------------------------------------------------------------------------------------
function notice(text, kind) {
	const node = $("notice");
	if (!text) {
		node.hidden = true;
		return;
	}
	node.hidden = false;
	node.className = `notice${kind ? ` ${kind}` : ""}`;
	node.textContent = text;
}

/** Appends `text` to `parent`, wrapping the character indexes in `positions` (within `[start, start + text.length)`) in <mark>. */
function appendHighlighted(parent, text, positions, start) {
	const marked = new Set();
	for (const position of positions) {
		if (position >= start && position < start + text.length) marked.add(position - start);
	}
	let run = "";
	let runMarked = false;
	const flush = () => {
		if (run === "") return;
		if (runMarked) {
			const mark = document.createElement("mark");
			mark.textContent = run;
			parent.appendChild(mark);
		} else {
			parent.appendChild(document.createTextNode(run));
		}
		run = "";
	};
	for (let i = 0; i < text.length; i++) {
		const isMarked = marked.has(i);
		if (isMarked !== runMarked) {
			flush();
			runMarked = isMarked;
		}
		run += text[i];
	}
	flush();
}

/** Filters and ranks the sessions for the current query. */
function computeFiltered() {
	const query = state.query.trim();
	if (query === "") {
		state.filtered = state.sessions.map((session) => ({
			session,
			positions: [],
			projectStart: session.name.length + 1,
		}));
		return;
	}
	const matches = [];
	for (const session of state.sessions) {
		const project = session.project || "";
		const combined = `${session.name} ${project}`;
		const match = fuzzy(query, combined);
		if (match === null) continue;
		matches.push({ session, score: match.score, positions: match.positions, projectStart: session.name.length + 1 });
	}
	matches.sort((a, b) => b.score - a.score || (b.session.touchedAt ?? 0) - (a.session.touchedAt ?? 0));
	state.filtered = matches;
}

function renderBound() {
	const name = $("boundName");
	if (state.bound) {
		name.textContent = state.bound.sessionName || state.bound.session;
		name.className = "name";
		$("unbind").hidden = false;
	} else {
		name.textContent = "Not bound";
		name.className = "name none";
		$("unbind").hidden = true;
	}
}

function renderList() {
	const list = $("list");
	list.textContent = "";
	computeFiltered();
	if (state.filtered.length === 0) {
		const row = document.createElement("div");
		row.className = "row empty";
		row.textContent =
			state.sessions.length === 0 ? "No sessions found on this Pi." : `No session matches “${state.query.trim()}”.`;
		list.appendChild(row);
		$("count").textContent = "";
		return;
	}
	// With no query the bound session is the active row, so Enter never re-binds by accident.
	if (state.query.trim() === "") {
		const boundIndex = state.filtered.findIndex((entry) => entry.session.session === state.bound?.session);
		state.active = boundIndex >= 0 ? boundIndex : 0;
	}
	if (state.active >= state.filtered.length) state.active = state.filtered.length - 1;
	if (state.active < 0) state.active = 0;
	state.filtered.forEach((entry, index) => {
		const { session, positions, projectStart } = entry;
		const row = document.createElement("div");
		row.className = `row${index === state.active ? " active" : ""}`;
		row.setAttribute("role", "option");
		row.setAttribute("aria-selected", index === state.active ? "true" : "false");
		const text = document.createElement("span");
		text.className = "text";
		const title = document.createElement("span");
		title.className = "title";
		appendHighlighted(title, session.name, positions, 0);
		const sub = document.createElement("span");
		sub.className = "sub";
		appendHighlighted(sub, session.project || "Global", positions, projectStart);
		text.appendChild(title);
		text.appendChild(sub);
		row.appendChild(text);
		if (session.attention === "working") {
			const dot = document.createElement("span");
			dot.className = "working";
			dot.title = "working";
			row.appendChild(dot);
		}
		if (state.bound?.session === session.session) {
			const check = document.createElement("span");
			check.className = "check";
			check.textContent = "✓";
			row.appendChild(check);
		}
		row.addEventListener("mousemove", () => {
			if (state.active === index) return;
			state.active = index;
			updateActiveRow();
		});
		row.addEventListener("click", () => bindSession(session));
		list.appendChild(row);
	});
	const total = state.sessions.length;
	const shown = state.filtered.length;
	$("count").textContent = state.query.trim() ? `${shown} / ${total}` : `${total} session${total === 1 ? "" : "s"}`;
}

function updateActiveRow() {
	const rows = Array.from($("list").children);
	rows.forEach((row, index) => {
		row.classList.toggle("active", index === state.active);
		row.setAttribute("aria-selected", index === state.active ? "true" : "false");
	});
	rows[state.active]?.scrollIntoView({ block: "nearest" });
}

// ---- actions -------------------------------------------------------------------------------------------------------
async function bindSession(session) {
	const answer = await background({
		type: "annotator.bindTab",
		tabId: state.tabId,
		session: session ? session.session : null,
	});
	if (!answer.ok) {
		notice(answer.error || "Could not change the binding.", "err");
		return;
	}
	state.bound = answer.binding ?? null;
	notice("");
	renderBound();
	renderList();
}

async function refresh() {
	const search = $("search");
	search.disabled = true;
	notice("");
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	state.tabId = tab?.id;
	if (state.tabId === undefined) {
		notice("No active tab.", "err");
		renderList();
		return;
	}
	const [sessionsAnswer, stateAnswer] = await Promise.all([
		background({ type: "annotator.sessions" }),
		background({ type: "annotator.tabState", tabId: state.tabId }),
	]);
	state.bound = stateAnswer.ok ? stateAnswer.binding : null;
	state.sessions = sessionsAnswer.ok ? sessionsAnswer.sessions : [];
	renderBound();
	if (!sessionsAnswer.ok) {
		notice(sessionsAnswer.error || "Cannot reach Pi Roam.", "err");
		if (String(sessionsAnswer.error || "").includes("No token")) $("connection").open = true;
	} else if (!stateAnswer.ok) {
		notice(stateAnswer.error || "Could not read this tab's binding.", "err");
	}
	search.disabled = false;
	renderList();
	updateActiveRow();
	search.focus();
}

async function loadSettings() {
	const { serverUrl, token } = await storageGet({ serverUrl: DEFAULT_SERVER, token: "" });
	$("server").value = serverUrl || DEFAULT_SERVER;
	$("token").value = token || "";
	if (!token) $("connection").open = true;
}

async function saveSettings() {
	const serverUrl = ($("server").value || DEFAULT_SERVER).trim().replace(/\/$/, "");
	const token = $("token").value.trim();
	await storageSet({ serverUrl, token });
	await refresh();
}

async function toggleAnnotate() {
	if (state.tabId === undefined) return;
	try {
		const answer = await chrome.tabs.sendMessage(state.tabId, { type: "annotator.toggle" });
		notice(answer?.active ? "Annotate mode is on: click an element or drag a box." : "Annotate mode is off.");
	} catch {
		notice("This page cannot be annotated (browser pages cannot). Open your site and try again.", "err");
	}
}

// ---- events ---------------------------------------------------------------------------------------------------------
$("search").addEventListener("input", () => {
	state.query = $("search").value;
	state.active = 0;
	renderList();
	updateActiveRow();
});

$("search").addEventListener("keydown", (event) => {
	if (event.key === "ArrowDown") {
		event.preventDefault();
		if (state.filtered.length === 0) return;
		state.active = (state.active + 1) % state.filtered.length;
		updateActiveRow();
	} else if (event.key === "ArrowUp") {
		event.preventDefault();
		if (state.filtered.length === 0) return;
		state.active = (state.active - 1 + state.filtered.length) % state.filtered.length;
		updateActiveRow();
	} else if (event.key === "Enter") {
		event.preventDefault();
		const entry = state.filtered[state.active];
		if (entry) bindSession(entry.session);
	} else if (event.key === "Escape") {
		event.preventDefault();
		if ($("search").value !== "") {
			$("search").value = "";
			state.query = "";
			state.active = 0;
			renderList();
			updateActiveRow();
		} else {
			$("search").blur();
		}
	}
});

$("unbind").addEventListener("click", () => bindSession(null));
$("refresh").addEventListener("click", refresh);
$("annotate").addEventListener("click", toggleAnnotate);
$("save").addEventListener("click", saveSettings);

loadSettings().then(refresh);
