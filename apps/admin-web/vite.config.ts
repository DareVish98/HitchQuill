import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [react()],
	server: {
		port: 4311,
		proxy: {
			"/api": {
				target: "http://127.0.0.1:4310",
				// The web app's line to a computer (docs/web-app.md).
				ws: true,
				rewrite: (path) => path.replace(/^\/api/, ""),
			},
		},
	},
});
