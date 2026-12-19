// A minimal smart-HTTP git server (git http-backend as CGI) that insists on
// Basic auth with the expected token, so the test proves the user's token
// reached the pod. It never logs the token.
const https = require("node:https");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const ROOT = "/repos";
const EXPECTED = process.env.EXPECTED_TOKEN;
fs.mkdirSync(ROOT, { recursive: true });
const repo = path.join(ROOT, "proj.git");
if (!fs.existsSync(repo)) {
	const env = {
		...process.env,
		GIT_AUTHOR_NAME: "seed",
		GIT_AUTHOR_EMAIL: "s@e.test",
		GIT_COMMITTER_NAME: "seed",
		GIT_COMMITTER_EMAIL: "s@e.test",
	};
	execFileSync("git", ["init", "--bare", "-b", "main", repo]);
	execFileSync("git", ["-C", repo, "config", "http.receivepack", "true"]);
	const w = "/tmp/seed";
	execFileSync("git", ["clone", repo, w], { env });
	fs.writeFileSync(w + "/README.md", "# proj\n");
	fs.mkdirSync(w + "/src");
	fs.writeFileSync(w + "/src/hello.txt", "hello\n");
	execFileSync("git", ["-C", w, "add", "-A"], { env });
	execFileSync("git", ["-C", w, "commit", "-m", "seed"], { env });
	execFileSync("git", ["-C", w, "push", "origin", "HEAD:main"], { env });
}
const server = https.createServer(
	{
		key: fs.readFileSync("/certs/srv.key"),
		cert: fs.readFileSync("/certs/srv.crt"),
	},
	(req, res) => {
		const m = /^Basic (.+)$/.exec(req.headers.authorization || "");
		const [user, pass] = m
			? Buffer.from(m[1], "base64").toString().split(/:(.*)/s)
			: [];
		const ok = Boolean(m) && pass === EXPECTED;
		if (!ok) {
			console.log(
				`DENIED ${req.method} ${req.url.split("?")[0]} (auth ${m ? "wrong token" : "missing"})`,
			);
			res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' });
			return res.end();
		}
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const body = Buffer.concat(chunks);
			const [p, q = ""] = req.url.split("?");
			console.log(`OK ${req.method} ${p} user=${user}`);
			const cgi = spawn("git", ["http-backend"], {
				env: {
					PATH: process.env.PATH,
					GIT_PROJECT_ROOT: ROOT,
					GIT_HTTP_EXPORT_ALL: "1",
					REQUEST_METHOD: req.method,
					PATH_INFO: p,
					QUERY_STRING: q,
					CONTENT_TYPE: req.headers["content-type"] || "",
					CONTENT_LENGTH: String(body.length),
					HTTP_CONTENT_ENCODING: req.headers["content-encoding"] || "",
					REMOTE_USER: user,
					REMOTE_ADDR: "127.0.0.1",
					GIT_COMMITTER_NAME: "srv",
					GIT_COMMITTER_EMAIL: "srv@e.test",
				},
			});
			const out = [];
			cgi.stdout.on("data", (c) => out.push(c));
			cgi.stderr.on("data", (c) => process.stderr.write(c));
			cgi.on("close", () => {
				const raw = Buffer.concat(out);
				const split =
					raw.indexOf("\r\n\r\n") >= 0
						? raw.indexOf("\r\n\r\n")
						: raw.indexOf("\n\n");
				const sepLen = raw.indexOf("\r\n\r\n") >= 0 ? 4 : 2;
				const head = raw.subarray(0, split).toString().split(/\r?\n/);
				let status = 200;
				const headers = {};
				for (const line of head) {
					const i = line.indexOf(":");
					if (i < 0) continue;
					const k = line.slice(0, i).trim(),
						v = line.slice(i + 1).trim();
					if (k.toLowerCase() === "status") status = parseInt(v, 10);
					else headers[k] = v;
				}
				res.writeHead(status, headers);
				res.end(raw.subarray(split + sepLen));
			});
			cgi.stdin.end(body);
		});
	},
);
server.listen(443, () => console.log("fake git listening on 443"));
