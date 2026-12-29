import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ArtifactsPage } from "./ArtifactsPage";
import { AdminApp } from "./admin/AdminApp";
import { IN_APP } from "./inApp";
import { SkeletonRows } from "./ui";
import { ArtifactsGallery } from "./web/ArtifactsGallery";
import { Icon, type IconName, Wordmark } from "./web/icons";
import { Seg, Title } from "./web/parts";
import type { Health, Identity } from "./web/types";
import { UsagePage } from "./web/UsagePage";
import "./styles.css";
import "./web/web.css";

async function readJson<T>(response: Response, what: string): Promise<T> {
	const type = response.headers.get("content-type") ?? "";
	if (!type.includes("json"))
		throw new Error(`${what} isn't responding. It may be starting or down.`);
	return (await response.json()) as T;
}

type Section = "usage" | "artifacts" | "admin";
const sectionOf = (pathname: string): Section =>
	pathname.startsWith("/admin")
		? "admin"
		: pathname.startsWith("/artifacts")
			? "artifacts"
			: "usage";

/** A popover that opens from its button and closes on Escape or a click outside. */
function Popover({
	label,
	className,
	icon,
	children,
	ariaLabel,
}: {
	label: React.ReactNode;
	className?: string;
	icon?: IconName;
	ariaLabel?: string;
	children: React.ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open) return;
		const away = (event: MouseEvent) => {
			if (!box.current?.contains(event.target as Node)) setOpen(false);
		};
		const onEscape = (event: KeyboardEvent) => {
			if (event.key === "Escape") setOpen(false);
		};
		document.addEventListener("mousedown", away);
		document.addEventListener("keydown", onEscape);
		return () => {
			document.removeEventListener("mousedown", away);
			document.removeEventListener("keydown", onEscape);
		};
	}, [open]);
	return (
		<div className="wanchor" ref={box}>
			<button
				type="button"
				className={className}
				aria-label={ariaLabel}
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				{icon ? <Icon name={icon} /> : null}
				{label}
			</button>
			{open ? <div className="wpop">{children}</div> : null}
		</div>
	);
}

/** What the Install button offers: the app first, then the editor. Each
 * line installs or updates one of them, which then updates itself; both put
 * the `hqai` command on the PATH. */
const INSTALLS = [
	{
		path: "/install-app",
		title: "HitchQuill",
		detail: "The app: chats, projects and runs, without an editor.",
	},
	{
		path: "/install",
		title: "HitchQuill Code",
		detail: "The editor, with HitchQuill built in.",
	},
] as const;

/** One line in Terminal installs or updates HitchQuill; it then updates itself. */
function Install() {
	const [copied, setCopied] = useState("");
	return (
		<Popover label="Install" icon="export" className="winstall">
			<h3>Install HitchQuill on your Mac</h3>
			<p>
				Paste a line into Terminal and press Return. It puts the app in
				Applications and opens it; after that it keeps itself up to date. Either
				one also gives you the hqai command for your terminal.
			</p>
			{INSTALLS.map((install) => {
				const command = `curl -fsSL ${window.location.origin}${install.path} | bash`;
				return (
					<section key={install.path} className="winstall-option">
						<h4>{install.title}</h4>
						<p>{install.detail}</p>
						<code>{command}</code>
						<div className="wrow wpop-actions">
							<button
								type="button"
								onClick={() =>
									void navigator.clipboard.writeText(command).then(
										() => setCopied(install.path),
										() => setCopied(`${install.path}:failed`),
									)
								}
							>
								<Icon name="copy" />
								{copied === install.path
									? "Copied"
									: copied === `${install.path}:failed`
										? "Select the command above"
										: `Copy ${install.title} command`}
							</button>
						</div>
					</section>
				);
			})}
		</Popover>
	);
}

const initials = (text: string) =>
	text
		.split(/[\s.@_-]+/)
		.filter(Boolean)
		.slice(0, 2)
		.map((part) => part[0]?.toUpperCase())
		.join("") || "?";

function Profile({ identity }: { identity: Identity }) {
	const name = identity.name ?? identity.userId;
	const roles = [
		identity.edition === "business" ? "Business user" : "Developer",
		...identity.roles.map((role) => role[0]?.toUpperCase() + role.slice(1)),
	];
	return (
		<Popover
			label={initials(name)}
			className="wav"
			ariaLabel={`Account: ${name}`}
		>
			<h3>{name}</h3>
			<p>{roles.join(" · ")}</p>
			<button
				type="button"
				onClick={() => window.location.assign("/oauth2/logout")}
			>
				Sign out
			</button>
		</Popover>
	);
}

function ArtifactsSection({ identity }: { identity: Identity }) {
	const [view, setView] = useState<"gallery" | "directory">("gallery");
	return (
		<>
			<Title
				name="Artifacts"
				right={
					<Seg
						label="View"
						options={[
							["gallery", "Gallery"],
							["directory", "Directory"],
						]}
						value={view}
						onChange={setView}
					/>
				}
			/>
			{view === "gallery" ? (
				<ArtifactsGallery csrfToken={identity.csrfToken} />
			) : (
				<div className="wadmin wdirectory">
					<p className="wlead">
						Search private and public artifacts, make nested folders, or drag an
						item to move it.
					</p>
					<ArtifactsPage csrfToken={identity.csrfToken} />
				</div>
			)}
		</>
	);
}

// Sign-in happens at the gateway (Envoy redirects to Entra before this page is
// served). Calls the page makes carry X-Requested-With so Envoy answers an
// expired sign-in with a 401 instead of a redirect; reloading the page then
// lets the gateway refresh or redo the sign-in. Once per 30 seconds, so a
// persistent failure shows an error rather than looping.
const RELOAD_KEY = "hitchquill-gateway-reload";
const pageFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
	const url = new URL(
		typeof input === "string" || input instanceof URL ? input : input.url,
		window.location.href,
	);
	if (url.origin !== window.location.origin || !url.pathname.startsWith("/api"))
		return pageFetch(input, init);
	const headers = new Headers(
		init?.headers ?? (input instanceof Request ? input.headers : undefined),
	);
	headers.set("x-requested-with", "XMLHttpRequest");
	const response = await pageFetch(input, { ...init, headers });
	if (response.status === 401) {
		try {
			const last = Number(sessionStorage.getItem(RELOAD_KEY) ?? 0);
			if (Date.now() - last > 30_000) {
				sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
				window.location.reload();
			}
		} catch {
			// Without storage the page just shows the 401.
		}
	}
	return response;
};

function App() {
	const [health, setHealth] = useState<Health | null>(null);
	const [identity, setIdentity] = useState<Identity | null>(null);
	const [error, setError] = useState("");
	const [healthChecked, setHealthChecked] = useState(false);
	const [identityChecked, setIdentityChecked] = useState(false);
	if (window.location.pathname === "/budget-bumps")
		window.location.replace("/admin/budgets");
	const [section, setSection] = useState<Section>(() =>
		sectionOf(window.location.pathname),
	);
	// Back and forward move between sections without loading the page again.
	useEffect(() => {
		const onPop = () => {
			setSection(sectionOf(window.location.pathname));
			setError("");
		};
		window.addEventListener("popstate", onPop);
		return () => window.removeEventListener("popstate", onPop);
	}, []);
	// Admin opens anew at its Overview when its tab is clicked from a section.
	const [adminVisit, setAdminVisit] = useState(0);
	const go = (next: Section) => {
		const path = { usage: "/", artifacts: "/artifacts", admin: "/admin" }[next];
		if (window.location.pathname !== path) {
			window.history.pushState(null, "", path);
			if (next === "admin") setAdminVisit((visit) => visit + 1);
		}
		setSection(next);
		setError("");
		window.scrollTo(0, 0);
	};
	useEffect(() => {
		fetch("/api/health")
			.then((response) => readJson<Health>(response, "The control plane"))
			.then(setHealth)
			.catch(() => setHealth(null))
			.finally(() => setHealthChecked(true));
		fetch("/api/auth/me", { credentials: "include" })
			.then(async (response) => {
				if (response.status === 401) return null;
				if (!response.ok) throw new Error("Identity service unavailable");
				return await readJson<Identity>(response, "The sign-in service");
			})
			.then(setIdentity)
			.catch((reason) =>
				setError(reason instanceof Error ? reason.message : String(reason)),
			)
			.finally(() => setIdentityChecked(true));
	}, []);
	const onError = useCallback((message: string) => setError(message), []);

	const unreachable = healthChecked && !health;
	const connection: [string, string] = !healthChecked
		? ["", "Checking…"]
		: health?.status === "ok"
			? ["ok", "Online"]
			: ["bad", "Control plane unreachable"];
	const admin = Boolean(identity?.roles.includes("admin"));
	const tabs: Array<[Section, string, IconName]> = [
		["usage", "Usage", "chart"],
		["artifacts", "Artifacts", "layers"],
		...(admin
			? [["admin", "Admin", "sliders"] as [Section, string, IconName]]
			: []),
	];

	return (
		// Inside the app the page takes the app's own look: none of the site's.
		<div className={IN_APP ? undefined : "web"}>
			<a className="skip" href="#main">
				Skip to content
			</a>
			{IN_APP ? null : (
				<header className="whead">
					<div className="wshell">
						<a
							className="wbrand"
							href="/"
							onClick={(event) => {
								event.preventDefault();
								go("usage");
							}}
						>
							<Wordmark />
						</a>
						<nav aria-label="Sections">
							{tabs.map(([id, name, icon]) => (
								<a
									key={id}
									href={
										{ usage: "/", artifacts: "/artifacts", admin: "/admin" }[id]
									}
									className={section === id ? "on" : undefined}
									aria-current={section === id ? "page" : undefined}
									onClick={(event) => {
										if (
											event.button !== 0 ||
											event.metaKey ||
											event.ctrlKey ||
											event.shiftKey ||
											event.altKey
										)
											return;
										event.preventDefault();
										go(id);
									}}
								>
									<Icon name={icon} />
									{name}
								</a>
							))}
							{identity ? (
								// HitchQuill in this browser, driving a computer of yours
								// (docs/web-app.md); a page of its own, not a section here.
								<a
									href="/app/"
									title="Use HitchQuill on one of your computers from this browser"
								>
									<Icon name="chat" />
									Open the app
								</a>
							) : null}
						</nav>
						<div className="wpush" />
						<small className="wonline" data-state={connection[0]} role="status">
							<i className="wdot" />
							{connection[1]}
						</small>
						<Install />
						{identity ? <Profile identity={identity} /> : null}
					</div>
				</header>
			)}
			<main id="main" className={IN_APP ? undefined : "wmain"}>
				{unreachable ? (
					<div className="notice" role="alert">
						<strong>Can't reach the control plane</strong>
						<p>
							Sign-in and usage need it. It may still be starting; try again in
							a minute. If this keeps happening, tell the HitchQuill team.
						</p>
					</div>
				) : error ? (
					<div className="notice" role="alert">
						<strong>Something went wrong</strong>
						<p>{error}</p>
					</div>
				) : null}
				{!identityChecked && !unreachable ? (
					<section className="wpanel">
						<SkeletonRows label="Checking your sign-in" rows={5} />
					</section>
				) : null}
				{identityChecked && !identity && !unreachable && !error ? (
					<section className="wpanel">
						<h2>You're signed out</h2>
						<p>Sign in again to see your usage.</p>
						<button type="button" onClick={() => window.location.reload()}>
							Sign in
						</button>
					</section>
				) : null}
				{identity && section === "admin" && !admin ? (
					<section className="wpanel">
						<h2>Administrator access required</h2>
						<p>The admin section is only for administrators.</p>
						<button type="button" onClick={() => go("usage")}>
							Back to your usage
						</button>
					</section>
				) : null}
				{identity && section === "admin" && admin ? (
					<AdminApp key={adminVisit} identity={identity} site />
				) : null}
				{identity && section === "artifacts" ? (
					IN_APP ? (
						<ArtifactsPage csrfToken={identity.csrfToken} />
					) : (
						<ArtifactsSection identity={identity} />
					)
				) : null}
				{identity && section === "usage" ? (
					<div className={IN_APP ? "web" : undefined}>
						<UsagePage identity={identity} onError={onError} />
					</div>
				) : null}
			</main>
			{IN_APP ? null : (
				<footer className="wfoot">
					HitchQuill · Counts and costs only. Prompts and chat titles stay
					private.
				</footer>
			)}
		</div>
	);
}

const root = document.getElementById("root");
if (!root) throw new Error("missing application root");

createRoot(root).render(
	<React.StrictMode>
		<App />
	</React.StrictMode>,
);
