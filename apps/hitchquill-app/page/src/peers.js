// The app's other places (docs/design/cloud-workspace.md, section 5): the
// person's cloud workspace and their other computers, as the app's main
// process reaches them (`window.hq.peers`, src/preload.ts). This computer is
// the primary host; each online peer joins the router while it is online.

/**
 * @typedef {{ id: string, name: string, kind: "cloud" | "computer", online: boolean, workspace?: { state: string } }} Peer
 * @typedef {{ list(): Promise<Peer[]>, request(peerId: string, message: Record<string, unknown>): Promise<any>, onEvent(peerId: string, listener: (message: any) => void): () => void, start(peerId: string): Promise<any> }} PeersApi
 */

/** The peers the app last heard of, for the footer's Cloud entry. */
/** @type {Peer[]} */
let known = [];
/** @type {Set<() => void>} */
const changed = new Set();
/** Whether this page already asked the cloud workspace to start. */
let started = false;

export function peerList() {
	return known;
}

/** @param {() => void} listener */
export function onPeers(listener) {
	changed.add(listener);
	return () => changed.delete(listener);
}

/**
 * @param {import("./hosts.js").Hosts} hosts
 * @param {{ request(message: any): Promise<any>, onEvent(listener: (message: any) => void): () => void, peers: PeersApi }} own
 */
export function peerHosts(hosts, own) {
	hosts.add({
		id: "here",
		name: "This computer",
		environment: "computer",
		bridge: own,
	});
	const sync = async () => {
		let peers = [];
		try {
			peers = await own.peers.list();
		} catch {
			peers = [];
		}
		known = peers;
		// The cloud workspace is where new chats run: start it with the app,
		// once, if it is stopped.
		const cloud = peers.find((peer) => peer.kind === "cloud");
		if (
			cloud &&
			!cloud.online &&
			!started &&
			cloud.workspace?.state !== "starting"
		) {
			started = true;
			void own.peers.start(cloud.id).catch(() => undefined);
		}
		const online = new Set(
			peers.filter((peer) => peer.online).map((peer) => peer.id),
		);
		for (const host of [...hosts.hosts])
			if (host.id !== "here" && !online.has(host.id)) hosts.remove(host.id);
		for (const peer of peers)
			if (peer.online && !hosts.host(peer.id))
				hosts.add({
					id: peer.id,
					name: peer.name,
					environment: peer.kind === "cloud" ? "cloud" : "computer",
					bridge: {
						request: (message) => own.peers.request(peer.id, message),
						onEvent: (listener) => own.peers.onEvent(peer.id, listener),
					},
				});
		for (const listener of changed) listener();
	};
	own.onEvent((message) => {
		if (message?.topic === "peers") void sync();
	});
	void sync();
}

/** Starts the cloud workspace from the app; it joins once it is online. */
export async function startCloud() {
	const own = /** @type {any} */ (window).hq;
	const cloud = known.find((peer) => peer.kind === "cloud");
	if (!own?.peers || !cloud) throw new Error("Cloud workspaces are off");
	return own.peers.start(cloud.id);
}
