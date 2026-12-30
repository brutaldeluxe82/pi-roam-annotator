// The annotator's two kinds (`olly.annotator.bridge`, `olly.annotator.pin`), their states, methods and ticks.
//
// The bridge is one seeded thing in Pi (Global): the token the browser extension shows and the sites it may send pins
// for, each bound to the session that receives them. Read shows the token and bindings; Write binds a site to a
// session (or unbinds it). A session's agents are Participants on what lives above them, so they may bind while Write
// is given from Participant up.
//
// A pin is one thing a person marked up on a live page: where it was, what it points at (a selector or accessible
// name, and the rectangle), the comment, and the path of the screenshot the extension cropped for it. Read shows it;
// Write resolves or dismisses it with a note.

import {
	arr,
	type IdOf,
	int,
	method,
	num,
	obj,
	oneOf,
	opt,
	participant,
	type Static,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { annotatorPlugin } from "./plugin.ts";

/** How a pin points at its target: one element (or accessibility-mirror control), or a rectangle. */
export const PinMode = oneOf("element", "region");

/** A pin's lifecycle: open until an agent resolves it (fixed) or dismisses it. */
export const PinStatus = oneOf("open", "fixed", "dismissed");

/** A pin's rectangle: `[x, y, width, height]` in CSS pixels of the page, with `viewport` the viewport it was marked on. */
export const PinRect = arr(num());

/** The viewport a pin was marked on: `[width, height]` in CSS pixels. */
export const PinViewport = arr(int());

/** Everything a pin holds. */
export const PinData = obj({
	/** The site's origin, as the extension sends it (`https://dj.ainger.cloud`). */
	site: str(),
	url: str(),
	path: str(),
	mode: PinMode,
	comment: str(),
	/** A CSS selector for the picked element, or `#access button[data-id="…"]` for an accessibility-mirror control. */
	selector: str(),
	/** Its ARIA role (or element tag) and accessible name, as the page gives them. */
	role: str(),
	name: str(),
	rect: PinRect,
	dpr: num(),
	viewport: PinViewport,
	status: PinStatus,
	createdAt: int(),
	resolution: opt(str()),
	resolvedAt: opt(int()),
	/** The absolute path of the screenshot on the Pi's machine, when one was sent. */
	screenshot: opt(str()),
});
/** A pin's data (see `PinData`). */
export type PinData = Static<typeof PinData>;

/** The empty pin a value starts at (every pin is written whole at its make). */
export const EMPTY_PIN: PinData = {
	site: "",
	url: "",
	path: "",
	mode: "element",
	comment: "",
	selector: "",
	role: "",
	name: "",
	rect: [0, 0, 0, 0],
	dpr: 1,
	viewport: [0, 0],
	status: "open",
	createdAt: 0,
};

/** One site's binding: the origin, and the session its pins are delivered to. */
export const SiteBinding = obj({
	origin: str({ min: 1, max: 300 }),
	session: str({ min: 1, max: 100 }),
	sessionName: str({ max: 200 }),
	boundAt: int(),
});
/** A site's binding (see `SiteBinding`). */
export type SiteBinding = Static<typeof SiteBinding>;

/** Every site's binding. */
export const Sites = arr(SiteBinding);

/** The bridge kind: its token and site bindings (one seeded thing in Pi). */
export const BridgeKind = annotatorPlugin.thing("bridge", {
	version: 1,
	state: { token: str(), sites: Sites },
	methods: {
		/** Reads the token and the site bindings. */
		info: method(obj({}), obj({ token: str(), sites: Sites })),
		/**
		 * Binds `origin` to session `session` (`sessionName` for people to read): its pins go there until bound again.
		 * Answers the bindings now.
		 */
		bindOrigin: method(
			obj({
				origin: str({ min: 1, max: 300 }),
				session: str({ min: 1, max: 100 }),
				sessionName: opt(str({ max: 200 })),
			}),
			obj({ sites: Sites }),
		),
		/** Removes `origin`'s binding. Answers the bindings now. */
		unbindOrigin: method(obj({ origin: str({ min: 1, max: 300 }) }), obj({ sites: Sites })),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["token", "sites", "info"], atLeast: viewer },
		write: {
			label: messages.message("tickWrite"),
			gives: ["read", "bindOrigin", "unbindOrigin"],
			atLeast: participant,
		},
	},
	input: obj({}),
	seed: { name: "Website Annotator", input: {} },
});

/** A bridge thing's id. */
export type BridgeId = IdOf<typeof BridgeKind>;

/** A bridge thing's id as a schema. */
export const BridgeId = str<BridgeId>();

/** The pin kind: one thing per annotation a person sent from the browser. Made by the plugin's server code alone. */
export const PinKind = annotatorPlugin.thing("pin", {
	version: 1,
	state: { pin: PinData },
	methods: {
		/** Reads the pin whole. */
		detail: method(obj({}), PinData),
		/** Marks the pin fixed, with the note of what was changed. Answers the pin now. */
		resolve: method(obj({ note: opt(str({ max: 2000 })) }), PinData),
		/** Dismisses the pin (not a thing to change), with the reason. Answers the pin now. */
		dismiss: method(obj({ reason: opt(str({ max: 2000 })) }), PinData),
		/** Opens the pin again, its resolution cleared. Answers the pin now. */
		reopen: method(obj({}), PinData),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["pin", "detail"], atLeast: viewer },
		write: {
			label: messages.message("tickWrite"),
			gives: ["read", "resolve", "dismiss", "reopen"],
			atLeast: participant,
		},
	},
	input: PinData,
});

/** A pin thing's id. */
export type PinId = IdOf<typeof PinKind>;

/** A pin thing's id as a schema. */
export const PinId = str<PinId>();

/**
 * One browser tab's binding: the tab's token (the extension's random id for that tab, for this browser session) and the
 * session its pins are delivered to. Made by the plugin's server code from the extension's bind-tab route alone.
 */
export const TabBinding = obj({
	tab: str({ min: 1, max: 120 }),
	session: str({ min: 1, max: 120 }),
	sessionName: str({ max: 200 }),
	boundAt: int(),
});
/** A tab binding's data (see `TabBinding`). */
export type TabBinding = Static<typeof TabBinding>;

/** The empty tab binding a value starts at. */
export const EMPTY_TAB: TabBinding = { tab: "", session: "", sessionName: "", boundAt: 0 };

/** The tab kind: one thing per browser tab bound to a session (in Global). Made by the plugin's server code alone. */
export const TabKind = annotatorPlugin.thing("tab", {
	version: 1,
	state: { binding: TabBinding },
	methods: {
		/** Reads the binding whole. */
		detail: method(obj({}), TabBinding),
		/** Binds the tab to `session` (`sessionName` for people to read). Answers the binding now. */
		set: method(obj({ session: str({ min: 1, max: 120 }), sessionName: opt(str({ max: 200 })) }), TabBinding),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["binding", "detail"], atLeast: viewer },
		write: { label: messages.message("tickWrite"), gives: ["read", "set"], atLeast: participant },
	},
	input: TabBinding,
});

/** A tab thing's id. */
export type TabId = IdOf<typeof TabKind>;

/** A tab thing's id as a schema. */
export const TabId = str<TabId>();
