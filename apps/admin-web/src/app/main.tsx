import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AdminApp } from "../admin/AdminApp";
import type { Identity } from "../admin/api";
import { EmptyState, SkeletonRows } from "../ui";
import "../styles.css";
import { host } from "./bridge";

/** Admin inside HitchQuill Code: the person's own sign-in, no browser. */
function App() {
	const [identity, setIdentity] = useState<Identity | null | undefined>();
	const [problem, setProblem] = useState<string | undefined>();
	useEffect(() => {
		fetch("/api/auth/me")
			.then(async (response) => {
				if (response.status === 401 || response.status === 403) return null;
				if (!response.ok)
					throw new Error(`The server answered ${response.status}`);
				return (await response.json()) as Identity;
			})
			.then(setIdentity, (error: unknown) =>
				setProblem(error instanceof Error ? error.message : String(error)),
			);
	}, []);
	if (problem)
		return (
			<main className="app-admin">
				<EmptyState title="Admin can't reach the server">{problem}</EmptyState>
			</main>
		);
	if (identity === undefined)
		return (
			<main className="app-admin">
				<SkeletonRows />
			</main>
		);
	if (identity === null)
		return (
			<main className="app-admin">
				<EmptyState title="Sign in to use Admin">
					<button
						type="button"
						className="primary"
						onClick={() => host.postMessage({ type: "signIn" })}
					>
						Sign in
					</button>
				</EmptyState>
			</main>
		);
	if (!identity.roles.includes("admin"))
		return (
			<main className="app-admin">
				<EmptyState title="Admin is for admins">
					Ask an admin to give you the admin role.
				</EmptyState>
			</main>
		);
	return (
		<main className="app-admin">
			<AdminApp identity={identity} />
		</main>
	);
}

const root = document.getElementById("root");
if (root) createRoot(root).render(React.createElement(App));
