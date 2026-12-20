// Opens a page in an Electron window with a DevTools port, so the preview can
// be driven from a script without a browser:
//   electron scripts/preview-window.cjs <url> --remote-debugging-port=<port>
// then: node scripts/drive.mjs <port> eval '<js>' | shot <file.png>
const { app, BrowserWindow } = require("electron");

const url =
	process.argv.find((value) => /^https?:\/\//.test(value)) ??
	"http://127.0.0.1:4400/";
app.whenReady().then(() => {
	const window = new BrowserWindow({
		width: 1440,
		height: 900,
		show: !process.env.HQ_HIDDEN,
	});
	void window.loadURL(url);
});
