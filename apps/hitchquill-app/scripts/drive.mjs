// Drives a page opened with a DevTools port (scripts/preview-window.cjs, or
// the app started with --remote-debugging-port):
//   node scripts/drive.mjs <port> eval '<js>'   prints the result as JSON
//   node scripts/drive.mjs <port> shot <file>   saves a PNG of the window
//   node scripts/drive.mjs <port> click <x> <y> a real mouse click
//   node scripts/drive.mjs <port> type '<text>' types into the focused field
//   node scripts/drive.mjs <port> key <Key>     Enter, Escape, Tab, ArrowDown…
import { writeFile } from "node:fs/promises";

const [port, op, ...args] = process.argv.slice(2);
const targets = await (
	await fetch(`http://127.0.0.1:${port}/json/list`)
).json();
const page = targets.find((target) => target.type === "page");
if (!page) throw new Error("No page on that port");
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
	socket.addEventListener("open", resolve, { once: true });
	socket.addEventListener("error", reject, { once: true });
});
let next = 1;
const pending = new Map();
socket.addEventListener("message", ({ data }) => {
	const message = JSON.parse(String(data));
	const waiter = pending.get(message.id);
	if (!waiter) return;
	pending.delete(message.id);
	if (message.error) waiter.reject(new Error(message.error.message));
	else waiter.resolve(message.result);
});
const send = (method, params = {}) =>
	new Promise((resolve, reject) => {
		const id = next++;
		pending.set(id, { resolve, reject });
		socket.send(JSON.stringify({ id, method, params }));
	});
const keys = {
	Enter: 13,
	Escape: 27,
	Tab: 9,
	ArrowDown: 40,
	ArrowUp: 38,
	ArrowLeft: 37,
	ArrowRight: 39,
	Backspace: 8,
};

if (op === "eval") {
	const { result, exceptionDetails } = await send("Runtime.evaluate", {
		expression: args[0],
		returnByValue: true,
		awaitPromise: true,
	});
	console.log(
		JSON.stringify(
			exceptionDetails
				? {
						error:
							exceptionDetails.exception?.description ?? exceptionDetails.text,
					}
				: result.value,
			null,
			1,
		),
	);
} else if (op === "shot") {
	const { data } = await send("Page.captureScreenshot", { format: "png" });
	await writeFile(args[0], Buffer.from(data, "base64"));
	console.log(args[0]);
} else if (op === "click") {
	const [x, y] = args.map(Number);
	for (const type of ["mousePressed", "mouseReleased"])
		await send("Input.dispatchMouseEvent", {
			type,
			x,
			y,
			button: "left",
			clickCount: 1,
		});
} else if (op === "type") {
	await send("Input.insertText", { text: args[0] });
} else if (op === "key") {
	const key = args[0];
	for (const type of ["keyDown", "keyUp"])
		await send("Input.dispatchKeyEvent", {
			type,
			key,
			code: key,
			windowsVirtualKeyCode: keys[key] ?? 0,
		});
}
socket.close();
