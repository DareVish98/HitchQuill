// The app's own requests in the preview.
const preferences = { theme: "dark" };

export const appHandlers = {
	"app.info": () => ({
		version: "0.1.0",
		platform: "darwin",
		folders: [
			{ path: "/Users/you", name: "Personal", home: true },
			{ path: "/Users/you/src/storefront", name: "storefront", home: false },
		],
		preferences: { ...preferences },
	}),
	"app.folders": () => appHandlers["app.info"]().folders,
	"app.setPreference": ({ key, value }) => {
		preferences[key] = value;
		return { ok: true };
	},
	"app.openLink": ({ url }) => {
		window.open(url, "_blank", "noopener");
		return { ok: true };
	},
};
