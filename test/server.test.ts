// The annotator's kinds on the server: the bridge holds a token and binds origins to sessions; a pin resolves and
// dismisses for a Participant, shows with Read alone, and reopens.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer } from "@earendil-works/pi-roam/v1/testing";
import { BridgeKind, EMPTY_PIN, type PinData, PinKind } from "../contract.ts";
import { annotatorPlugin } from "../plugin.ts";
import annotatorServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const SESSION = "019a2c00-0000-7000-8000-000000000001";

const SAMPLE: PinData = {
	...EMPTY_PIN,
	site: "https://dj.ainger.cloud",
	url: "https://dj.ainger.cloud/studio",
	path: "/studio",
	mode: "element",
	comment: "Play button too small",
	selector: "#access button[data-id='0000000000000001']",
	role: "button",
	name: "Play",
	rect: [412, 88, 96, 32],
	dpr: 2,
	viewport: [1440, 900],
	createdAt: 1798620000000,
};

describe("the bridge", () => {
	let k: KindServer<typeof BridgeKind>;
	beforeEach(async () => {
		k = await kindServer({ name: annotatorPlugin.name, root: ROOT, server: annotatorServer }, BridgeKind, context);
	});
	afterEach(() => k.close());

	it("makes a token at its make and binds an origin to a session", async () => {
		const ann = await k.person("Ann");
		const bridge = await k.thingIn(k.pi, "Website Annotator");
		await k.role(k.pi, bridge, { kind: "person", person: ann.person }, "participant");
		await k.holding(ann, k.pi, bridge, async (ref, ctx) => {
			const before = await ref.info!({}, ctx);
			assert.match(before.token, /^[0-9a-f]{48}$/);
			assert.deepEqual(before.sites, []);
			const bound = await ref.bindOrigin!(
				{ origin: "https://dj.ainger.cloud", session: SESSION, sessionName: "Dainger Beatz polish" },
				ctx,
			);
			assert.deepEqual(bound.sites, [
				{
					origin: "https://dj.ainger.cloud",
					session: SESSION,
					sessionName: "Dainger Beatz polish",
					boundAt: bound.sites[0]!.boundAt,
				},
			]);
			// Binding the origin again replaces its session.
			const rebound = await ref.bindOrigin!({ origin: "https://dj.ainger.cloud", session: "other" }, ctx);
			assert.equal(rebound.sites.length, 1);
			assert.equal(rebound.sites[0]?.session, "other");
			const unbound = await ref.unbindOrigin!({ origin: "https://dj.ainger.cloud" }, ctx);
			assert.deepEqual(unbound.sites, []);
			const after = await ref.info!({}, ctx);
			assert.equal(after.token, before.token, "the token never changes");
		});
	});

	it("shows the token to a Viewer and refuses the binding methods", async () => {
		const ann = await k.person("Ann");
		const bridge = await k.thingIn(k.pi, "Website Annotator");
		await k.role(k.pi, bridge, { kind: "person", person: ann.person }, "viewer");
		await k.holding(ann, k.pi, bridge, async (ref, ctx) => {
			const info = await ref.info!({}, ctx);
			assert.match(info.token, /^[0-9a-f]{48}$/);
			assert.equal(ref.bindOrigin, undefined);
		});
	});
});

describe("a pin", () => {
	let k: KindServer<typeof PinKind>;
	beforeEach(async () => {
		k = await kindServer({ name: annotatorPlugin.name, root: ROOT, server: annotatorServer }, PinKind, context);
	});
	afterEach(() => k.close());

	it("resolves with a note, reopens, and dismisses", async () => {
		const ann = await k.person("Ann");
		const pin = await k.thingIn(k.pi, "Play button too small", SAMPLE);
		await k.role(k.pi, pin, { kind: "person", person: ann.person }, "participant");
		await k.holding(ann, k.pi, pin, async (ref, ctx) => {
			const shown = await ref.detail!({}, ctx);
			assert.equal(shown.status, "open");
			assert.equal(shown.comment, "Play button too small");
			const fixed = await ref.resolve!({ note: "bumped to 48px" }, ctx);
			assert.equal(fixed.status, "fixed");
			assert.equal(fixed.resolution, "bumped to 48px");
			assert.ok(typeof fixed.resolvedAt === "number");
			const reopened = await ref.reopen!({}, ctx);
			assert.equal(reopened.status, "open");
			assert.equal(reopened.resolution, undefined);
			const dismissed = await ref.dismiss!({ reason: "not a thing to change" }, ctx);
			assert.equal(dismissed.status, "dismissed");
			assert.equal(dismissed.resolution, "not a thing to change");
		});
	});

	it("shows to a Viewer with Read alone", async () => {
		const ann = await k.person("Ann");
		const pin = await k.thingIn(k.pi, "Play button too small", SAMPLE);
		await k.role(k.pi, pin, { kind: "person", person: ann.person }, "viewer");
		await k.holding(ann, k.pi, pin, async (ref, ctx) => {
			const shown = await ref.detail!({}, ctx);
			assert.equal(shown.name, "Play");
			assert.equal(ref.resolve, undefined);
			assert.equal(ref.dismiss, undefined);
		});
	});
});
