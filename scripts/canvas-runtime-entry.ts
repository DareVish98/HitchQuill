type CanvasNode =
	| null
	| string
	| number
	| { tag: string; props: Record<string, unknown>; children: CanvasNode[] };

export {};

type MountOptions = {
	/** Where to load the sandbox worker from (the editor). */
	workerUri?: string;
	/** The sandbox worker's code itself (a published page has nowhere to fetch it from). */
	workerSource?: string;
	generation: number;
	nonce: string;
	timeoutMs?: number;
};

type RuntimeHandle = { dispose(): void };

declare global {
	interface Window {
		HitchQuillCanvasRuntime: {
			mount(
				source: string,
				container: HTMLElement,
				options: MountOptions,
			): RuntimeHandle;
		};
	}
}

const MAX_SOURCE_BYTES = 256_000;
const MAX_OUTPUT_BYTES = 1_000_000;
const MAX_NODES = 2_000;
const MAX_DEPTH = 40;
const DEFAULT_TIMEOUT_MS = 2_000;
const MAX_WORKER_BUNDLE_BYTES = 4_000_000;
const ALLOWED_TAGS = new Set([
	"article",
	"aside",
	"blockquote",
	"button",
	"code",
	"dd",
	"div",
	"dl",
	"dt",
	"em",
	"figcaption",
	"figure",
	"footer",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"header",
	"hr",
	"kbd",
	"li",
	"main",
	"mark",
	"nav",
	"ol",
	"p",
	"pre",
	"section",
	"small",
	"span",
	"strong",
	"sub",
	"sup",
	"table",
	"tbody",
	"td",
	"tfoot",
	"th",
	"thead",
	"tr",
	"ul",
]);
const UNITLESS_STYLE = new Set(["flex", "fontWeight", "lineHeight", "opacity"]);
const ALLOWED_STYLE = new Set([
	"alignItems",
	"borderBottom",
	"borderCollapse",
	"borderLeft",
	"borderRight",
	"borderTop",
	"overflowWrap",
	"textTransform",
	"verticalAlign",
	"backgroundColor",
	"border",
	"borderColor",
	"borderRadius",
	"borderStyle",
	"borderWidth",
	"color",
	"display",
	"flex",
	"flexDirection",
	"flexWrap",
	"fontFamily",
	"fontSize",
	"fontStyle",
	"fontWeight",
	"gap",
	"gridTemplateColumns",
	"height",
	"justifyContent",
	"lineHeight",
	"margin",
	"marginBottom",
	"marginLeft",
	"marginRight",
	"marginTop",
	"maxWidth",
	"minHeight",
	"opacity",
	"overflow",
	"padding",
	"paddingBottom",
	"paddingLeft",
	"paddingRight",
	"paddingTop",
	"textAlign",
	"textDecoration",
	"whiteSpace",
	"width",
]);

function assertTree(node: CanvasNode, depth = 0, count = { value: 0 }): void {
	if (depth > MAX_DEPTH) throw new Error("canvas tree depth limit exceeded");
	if (node === null || typeof node === "string" || typeof node === "number")
		return;
	if (!node || typeof node !== "object" || !ALLOWED_TAGS.has(node.tag))
		throw new Error("canvas component is not allowlisted");
	count.value += 1;
	if (count.value > MAX_NODES) throw new Error("canvas node limit exceeded");
	if (
		!node.props ||
		typeof node.props !== "object" ||
		!Array.isArray(node.children)
	)
		throw new Error("canvas output is malformed");
	for (const child of node.children) assertTree(child, depth + 1, count);
}

function applyProps(
	element: HTMLElement,
	props: Record<string, unknown>,
): void {
	for (const [name, value] of Object.entries(props)) {
		if (name === "className" && typeof value === "string") {
			element.className = value.slice(0, 1_000);
			continue;
		}
		if (name === "style" && value && typeof value === "object") {
			for (const [property, styleValue] of Object.entries(value)) {
				if (!ALLOWED_STYLE.has(property))
					throw new Error(`canvas style is not allowlisted: ${property}`);
				if (!["string", "number"].includes(typeof styleValue))
					throw new Error("canvas style value is invalid");
				const text =
					typeof styleValue === "number" && !UNITLESS_STYLE.has(property)
						? `${styleValue}px`
						: String(styleValue);
				if (/url\s*\(|expression\s*\(|@import/i.test(text))
					throw new Error("canvas style contains a forbidden value");
				(element.style as unknown as Record<string, string>)[property] = text;
			}
			continue;
		}
		if (name === "data-action" && /^h\d{1,5}$/.test(String(value))) {
			element.setAttribute(name, String(value));
			continue;
		}
		if (
			(name === "title" || name === "role" || name.startsWith("aria-")) &&
			(typeof value === "string" || typeof value === "number")
		) {
			element.setAttribute(name, String(value).slice(0, 4_000));
			continue;
		}
		throw new Error(`canvas property is not allowlisted: ${name}`);
	}
}

function materialize(node: CanvasNode): Node {
	if (node === null) return document.createTextNode("");
	if (typeof node === "string" || typeof node === "number")
		return document.createTextNode(String(node));
	const element = document.createElement(node.tag);
	applyProps(element, node.props);
	for (const child of node.children) element.append(materialize(child));
	return element;
}

window.HitchQuillCanvasRuntime = {
	mount(source, container, options) {
		if (new TextEncoder().encode(source).byteLength > MAX_SOURCE_BYTES)
			throw new Error("canvas source size limit exceeded");
		if (
			options.workerSource === undefined &&
			!/^vscode-webview-resource:|^https:\/\//.test(options.workerUri ?? "")
		)
			throw new Error("canvas worker URI is invalid");

		let disposed = false;
		let busy = false;
		let actionTimer: number | undefined;
		let worker: Worker | undefined;
		const controller = new AbortController();
		const fail = (message: string) => {
			if (!disposed)
				container.dispatchEvent(
					new CustomEvent("hitchquill-canvas-error", { detail: message }),
				);
		};
		const timeout = window.setTimeout(
			() => {
				controller.abort();
				worker?.terminate();
				fail("Canvas render timed out and was terminated.");
			},
			Math.min(Math.max(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 100), 5_000),
		);

		const run = async () => {
			let bytes: ArrayBuffer | Uint8Array;
			if (options.workerSource !== undefined)
				bytes = new TextEncoder().encode(options.workerSource);
			else {
				const response = await fetch(options.workerUri as string, {
					credentials: "omit",
					signal: controller.signal,
				});
				if (!response.ok)
					throw new Error("canvas sandbox worker could not load");
				const declaredSize = Number(
					response.headers.get("content-length") ?? 0,
				);
				if (declaredSize > MAX_WORKER_BUNDLE_BYTES)
					throw new Error("canvas sandbox worker bundle is oversized");
				bytes = await response.arrayBuffer();
			}
			if (bytes.byteLength > MAX_WORKER_BUNDLE_BYTES)
				throw new Error("canvas sandbox worker bundle is oversized");
			if (disposed) return;
			const blobUrl = URL.createObjectURL(
				new Blob([bytes], { type: "text/javascript" }),
			);
			worker = new Worker(blobUrl, { name: "hitchquill-canvas-sandbox" });
			URL.revokeObjectURL(blobUrl);

			worker.addEventListener("message", (event) => {
				if (disposed) return;
				const message = event.data;
				if (
					!message ||
					typeof message !== "object" ||
					message.nonce !== options.nonce ||
					message.generation !== options.generation
				)
					return;
				window.clearTimeout(timeout);
				window.clearTimeout(actionTimer);
				busy = false;
				if (message.type === "error") {
					worker?.terminate();
					container.dispatchEvent(
						new CustomEvent("hitchquill-canvas-error", {
							detail: String(message.error),
						}),
					);
					return;
				}
				try {
					const encoded = JSON.stringify(message.tree);
					if (new TextEncoder().encode(encoded).byteLength > MAX_OUTPUT_BYTES)
						throw new Error("canvas output size limit exceeded");
					assertTree(message.tree);
					container.replaceChildren(materialize(message.tree));
				} catch (error) {
					container.dispatchEvent(
						new CustomEvent("hitchquill-canvas-error", {
							detail: error instanceof Error ? error.message : String(error),
						}),
					);
				}
			});
			worker.addEventListener("error", (event) => {
				window.clearTimeout(timeout);
				worker?.terminate();
				fail(event.message);
			});
			worker.postMessage({
				type: "render",
				source,
				nonce: options.nonce,
				generation: options.generation,
			});
		};
		void run().catch((error) => {
			window.clearTimeout(timeout);
			if (!disposed && !controller.signal.aborted)
				fail(error instanceof Error ? error.message : String(error));
		});

		// A click on an element the canvas marked as an action goes back to
		// the worker, which runs the handler and renders again. One at a time,
		// and a handler that does not finish in time ends the worker.
		const onClick = (event: Event) => {
			const target = (event.target as Element | null)?.closest?.(
				"[data-action]",
			);
			const action = target?.getAttribute("data-action");
			if (!action || !worker || busy || disposed) return;
			busy = true;
			actionTimer = window.setTimeout(() => {
				worker?.terminate();
				fail("Canvas action timed out and was terminated.");
			}, DEFAULT_TIMEOUT_MS);
			worker.postMessage({
				type: "action",
				action,
				nonce: options.nonce,
				generation: options.generation,
			});
		};
		container.addEventListener("click", onClick);

		return {
			dispose() {
				disposed = true;
				container.removeEventListener("click", onClick);
				window.clearTimeout(actionTimer);
				window.clearTimeout(timeout);
				controller.abort();
				worker?.terminate();
			},
		};
	},
};
