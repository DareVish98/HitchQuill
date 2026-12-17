// @babel/standalone intentionally ships its browser bundle without TypeScript
// declarations; this worker uses only its documented transform entry point.
// @ts-expect-error no declarations are published for the browser bundle
import * as Babel from "@babel/standalone";
import { createLibrary } from "./canvas-components.ts";

const MAX_SOURCE_BYTES = 256_000;
const MAX_TRANSFORMED_BYTES = 512_000;
const MAX_API_CALLS = 10_000;
const MAX_NODES = 2_000;
const MAX_DEPTH = 40;
const FORBIDDEN_GLOBALS = [
	"fetch",
	"XMLHttpRequest",
	"WebSocket",
	"EventSource",
	"Worker",
	"SharedWorker",
	"navigator",
	"location",
	"indexedDB",
	"caches",
	"importScripts",
	"process",
	"Buffer",
	"require",
	"module",
	"exports",
	"acquireVsCodeApi",
];

type GuestElement = {
	type: unknown;
	props?: Record<string, unknown> & { children?: unknown };
};

type Handler = () => void;

/** A canvas that has been compiled once and can render again after a click.
 * Hook state lives here, in the worker, for as long as the worker does. */
export type CanvasSession = {
	render(): unknown;
	dispatch(action: string): unknown;
};

const MAX_RERENDERS = 10;

export function createSession(source: string): CanvasSession {
	if (new TextEncoder().encode(source).byteLength > MAX_SOURCE_BYTES)
		throw new Error("canvas source size limit exceeded");
	let calls = 0;
	const createElement = (
		type: unknown,
		props: Record<string, unknown> | null,
		...children: unknown[]
	) => {
		calls += 1;
		if (calls > MAX_API_CALLS)
			throw new Error("canvas API call limit exceeded");
		if (type === undefined || type === null)
			throw new Error(
				"canvas component is not defined; check its name against the canvas library",
			);
		return { type, props: { ...(props ?? {}), children } };
	};

	const hooks: unknown[] = [];
	const setters: Array<(value: unknown) => void> = [];
	let hookIndex = 0;
	let dirty = false;
	let rendering = false;
	const useState = (initial: unknown) => {
		const index = hookIndex++;
		if (!(index in hooks))
			hooks[index] =
				typeof initial === "function" ? (initial as () => unknown)() : initial;
		setters[index] ??= (value: unknown) => {
			const next =
				typeof value === "function"
					? (value as (previous: unknown) => unknown)(hooks[index])
					: value;
			if (Object.is(next, hooks[index])) return;
			hooks[index] = next;
			if (!rendering) dirty = true;
		};
		return [hooks[index], setters[index]];
	};
	const useMemo = (factory: () => unknown, deps?: unknown[]) => {
		const index = hookIndex++;
		const previous = hooks[index] as
			| { deps?: unknown[]; value: unknown }
			| undefined;
		if (
			previous &&
			deps &&
			previous.deps &&
			deps.length === previous.deps.length &&
			deps.every((value, position) =>
				Object.is(value, previous.deps?.[position]),
			)
		)
			return previous.value;
		const value = factory();
		hooks[index] = { deps, value };
		return value;
	};
	const useRef = (initial: unknown) => {
		const index = hookIndex++;
		hooks[index] ??= { current: initial };
		return hooks[index];
	};
	const useReducer = (
		reducer: (state: unknown, action: unknown) => unknown,
		initial: unknown,
	) => {
		const [state, set] = useState(initial) as [
			unknown,
			(value: unknown) => void,
		];
		return [state, (action: unknown) => set(reducer(state, action))];
	};
	const noop = () => undefined;
	const Fragment = Symbol("Fragment");
	const React = Object.freeze({
		createElement,
		Fragment,
		useState,
		useMemo,
		useCallback: (callback: unknown, deps?: unknown[]) =>
			useMemo(() => callback, deps),
		useRef,
		useReducer,
		useEffect: noop,
		useLayoutEffect: noop,
	});
	const library = Object.freeze(createLibrary(createElement));

	const transformed = Babel.transform(source, {
		filename: "canvas.tsx",
		presets: [["react", { runtime: "classic" }], "typescript"],
		plugins: ["transform-modules-commonjs"],
	}).code;
	if (new TextEncoder().encode(transformed).byteLength > MAX_TRANSFORMED_BYTES)
		throw new Error("canvas transformed output limit exceeded");
	const guestModule = { exports: {} as Record<string, unknown> };
	const guestRequire = (name: string) => {
		if (name === "react") return { ...React, default: React };
		if (name === "cursor/canvas" || name === "hitchquill/canvas")
			return library;
		throw new Error(`canvas import is not allowlisted: ${name}`);
	};
	const capabilityValues = FORBIDDEN_GLOBALS.map((name) => {
		if (name === "require") return guestRequire;
		if (name === "module") return guestModule;
		if (name === "exports") return guestModule.exports;
		return undefined;
	});
	new Function("React", ...FORBIDDEN_GLOBALS, `"use strict";${transformed}`)(
		React,
		...capabilityValues,
	);
	const Component = guestModule.exports.default ?? guestModule.exports;
	if (typeof Component !== "function")
		throw new Error("canvas must default-export a component");

	let handlers = new Map<string, Handler>();
	const render = () => {
		hookIndex = 0;
		calls = 0;
		handlers = new Map();
		rendering = true;
		try {
			return normalize(
				(Component as () => unknown)(),
				0,
				{ value: 0 },
				handlers,
				Fragment,
			);
		} finally {
			rendering = false;
		}
	};
	return {
		render,
		dispatch(action) {
			const handler = handlers.get(action);
			if (!handler) throw new Error("canvas action is not available");
			dirty = false;
			handler();
			let tree = render();
			for (let pass = 0; dirty && pass < MAX_RERENDERS; pass++) {
				dirty = false;
				tree = render();
			}
			return tree;
		},
	};
}

export function renderGuest(source: string): unknown {
	return createSession(source).render();
}

function normalize(
	value: unknown,
	depth: number,
	count: { value: number },
	handlers: Map<string, Handler>,
	fragment: symbol,
): unknown {
	if (depth > MAX_DEPTH) throw new Error("canvas tree depth limit exceeded");
	if (value == null || typeof value === "boolean") return null;
	if (typeof value === "string" || typeof value === "number") return value;
	const next = (child: unknown) =>
		normalize(child, depth + 1, count, handlers, fragment);
	if (Array.isArray(value))
		return {
			tag: "div",
			props: { style: { display: "contents" } },
			children: value.map(next),
		};
	if (!value || typeof value !== "object")
		throw new Error("canvas returned an unsupported value");
	count.value += 1;
	if (count.value > MAX_NODES) throw new Error("canvas node limit exceeded");
	const element = value as GuestElement;
	if (typeof element.type === "function")
		return next(
			(element.type as (props: Record<string, unknown>) => unknown)(
				element.props ?? {},
			),
		);
	const props = { ...(element.props ?? {}) };
	const rawChildren = props.children;
	delete props.children;
	const children = Array.isArray(rawChildren)
		? rawChildren
		: rawChildren === undefined
			? []
			: [rawChildren];
	if (element.type === fragment)
		return {
			tag: "div",
			props: { style: { display: "contents" } },
			children: children.map(next),
		};
	if (typeof element.type !== "string")
		throw new Error("canvas component is not allowlisted");
	for (const [name, prop] of Object.entries(props)) {
		if (typeof prop !== "function") continue;
		delete props[name];
		// Clicks are the one interaction: the page sends back this id and the
		// canvas runs the handler here, in the worker.
		if (name !== "onClick")
			throw new Error("canvas event handlers are not allowed (only onClick)");
		const id = `h${handlers.size}`;
		handlers.set(id, prop as Handler);
		props["data-action"] = id;
	}
	return {
		tag: element.type,
		props,
		children: children.map(next),
	};
}

const workerScope = globalThis as unknown as {
	addEventListener?: (
		type: string,
		listener: (event: MessageEvent) => void,
	) => void;
	postMessage(message: unknown): void;
};

let session: CanvasSession | undefined;

workerScope.addEventListener?.("message", (event: MessageEvent) => {
	const message = event.data;
	if (!message || (message.type !== "render" && message.type !== "action"))
		return;
	try {
		if (message.type === "render")
			session = createSession(String(message.source));
		else if (!session) throw new Error("canvas has not rendered yet");
		workerScope.postMessage({
			type: "result",
			nonce: message.nonce,
			generation: message.generation,
			tree:
				message.type === "render"
					? session?.render()
					: session?.dispatch(String(message.action)),
		});
	} catch (error) {
		workerScope.postMessage({
			type: "error",
			nonce: message.nonce,
			generation: message.generation,
			error: error instanceof Error ? error.message : String(error),
		});
	}
});
