// The plugin's texts people read: its ticks' labels and its kinds' titles.

import { annotatorPlugin } from "./plugin.ts";

export const messages = annotatorPlugin.messages({
	en: {
		bridgeTitle: "Website Annotator bridge",
		pinTitle: "Annotation pin",
		tickRead: "Read",
		tickWrite: "Change",
	},
	de: {
		bridgeTitle: "Website-Annotator-Brücke",
		pinTitle: "Anmerkungs-Pin",
		tickRead: "Lesen",
		tickWrite: "Ändern",
	},
});
