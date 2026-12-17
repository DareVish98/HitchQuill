import assert from "node:assert/strict";
import test from "node:test";
import { createSession, renderGuest } from "./canvas-worker-entry.ts";

test("canvas worker produces a bounded declarative tree", () => {
	const tree = renderGuest(`
		import React from "react";
		export default function Safe() {
			return <section aria-label="status"><h1>Safe</h1><p>Ready</p></section>;
		}
	`);
	assert.deepEqual(tree, {
		tag: "section",
		props: { "aria-label": "status" },
		children: [
			{ tag: "h1", props: {}, children: ["Safe"] },
			{ tag: "p", props: {}, children: ["Ready"] },
		],
	});
});

test("canvas worker shadows ambient capabilities and rejects event functions", () => {
	const tree = renderGuest(`
		import React from "react";
		export default () => <p>{[
			typeof fetch,
			typeof WebSocket,
			typeof process,
			typeof acquireVsCodeApi,
		].join(",")}</p>;
	`);
	assert.deepEqual(tree, {
		tag: "p",
		props: {},
		children: ["undefined,undefined,undefined,undefined"],
	});
	assert.throws(
		() =>
			renderGuest(`
				export default () => { require("node:fs"); return null; };
			`),
		/import is not allowlisted/,
	);
	assert.throws(
		() =>
			renderGuest(`
				import React from "react";
				export default () => <button onMouseOver={() => {}}>No</button>;
			`),
		/event handlers are not allowed/,
	);
});

test("canvas worker fails closed on API and tree budgets", () => {
	assert.throws(
		() =>
			renderGuest(`
				import React from "react";
				export default () => {
					for (let index = 0; index < 10001; index++) React.createElement("i");
					return <p>never</p>;
				};
			`),
		/API call limit exceeded/,
	);
	assert.throws(
		() =>
			renderGuest(`
				import React from "react";
				export default () => <div>{Array.from({ length: 2001 }, (_, i) => <span>{i}</span>)}</div>;
			`),
		/node limit exceeded/,
	);
});

test("canvas library components render from cursor/canvas", () => {
	const tree = renderGuest(`
		import { Stack, Row, H1, Stat, Pill, Table, BarChart, Callout, Grid } from "cursor/canvas";
		export default () => (
			<Stack gap={8}>
				<H1>Title</H1>
				<Row><Pill active>One</Pill></Row>
				<Grid columns={2}><Stat label="Total" value="3" tone="info" /></Grid>
				<Callout tone="info" title="Note">Body</Callout>
				<Table headers={["A"]} rows={[["x"], ["y"]]} />
				<BarChart categories={["1", "2"]} series={[{ name: "n", data: [1, 2] }]} />
			</Stack>
		);
	`);
	const text = JSON.stringify(tree);
	for (const word of [
		"Title",
		"One",
		"Total",
		"Note",
		"Body",
		'"x"',
		'"y"',
		"n: 2",
	])
		assert.ok(text.includes(word), `missing ${word}`);
	assert.equal(tree.tag, "div");
});

test("canvas clicks run in the worker and render again with new state", () => {
	const session = createSession(`
		import { useState } from "react";
		import { Pill, Stack } from "cursor/canvas";
		export default function Counter() {
			const [count, setCount] = useState(0);
			return (
				<Stack>
					<Pill onClick={() => setCount((value) => value + 1)}>count {count}</Pill>
				</Stack>
			);
		}
	`);
	const first = JSON.stringify(session.render());
	assert.match(first, /"data-action":"h0"/);
	assert.ok(first.includes("count "));
	assert.ok(first.includes('"children":["count ",0]'));
	const second = JSON.stringify(session.dispatch("h0"));
	assert.ok(second.includes('"children":["count ",1]'));
	assert.throws(() => session.dispatch("h99"), /action is not available/);
});

test("canvas names that the library lacks fail with a clear error", () => {
	assert.throws(
		() =>
			renderGuest(`
				import { Nope } from "cursor/canvas";
				export default () => <Nope />;
			`),
		/component is not defined/,
	);
});
