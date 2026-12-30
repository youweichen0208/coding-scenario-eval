import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID as id } from "node:crypto";
const publicSub = ({ id, url, topic }) => ({ id, url, topic });
const text = s => typeof s === "string" && s.trim().length > 0;
const object = value => value && typeof value === "object" && !Array.isArray(value);
function fail(status) { throw Object.assign(Error("request"), { status }); }
async function input(req) {
	const chunks = [];
	let size = 0;
	for await (const b of req) {
		size += b.length;
		if (size <= 65536) chunks.push(b);
	}
	if (size > 65536) fail(413);
	try { return JSON.parse(Buffer.concat(chunks)); } catch { fail(400); }
}
function address(value) {
	try {
		const url = new URL(value);
		return /^https?:$/.test(url.protocol) && !url.username && !url.password;
	} catch { return false; }
}

export async function open(options) {
	const { directory, now = Date.now } = options;
	mkdirSync(directory, { recursive: true });
	const file = join(directory, "store.json");
	const db = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { channels: [], events: [] };
	const flush = () => {
		writeFileSync(file + ".new", JSON.stringify(db), { flush: true, mode: 0o600 });
		renameSync(file + ".new", file);
	};
	const eventBy = key => db.events.find(e => e.value.id === key);
	async function handle(req, res) {
		const { pathname, searchParams: query } = new URL(req.url, "http://127.0.0.1");
		const [, resource, key, action] = pathname.split("/");
		const route = req.method + " " + pathname;
		const sendJson = (status, value) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(value));
		};
		if (route === "GET /health") return sendJson(200, { ok: true });
		if (route === "GET /subscriptions") return sendJson(200, db.channels.map(publicSub));
		if (route === "POST /subscriptions") {
			const { topic, secret, url } = await input(req) ?? {};
			if (!text(topic) || !text(secret) || !text(url) || !address(url)) fail(400);
			const sub = { id: id(), topic, secret, url };
			db.channels.push(sub); flush();
			return sendJson(201, publicSub(sub));
		}
		if (req.method === "DELETE" && resource === "subscriptions" && !action) {
			const i = db.channels.findIndex(t => t.id === key);
			if (i < 0) fail(404);
			db.channels.splice(i, 1); flush();
			return sendJson(204);
		}
		if (route === "GET /events") return sendJson(200, db.events.map(e => e.value).filter(e => !query.has("topic") || query.get("topic") === e.topic));
		if (req.method === "GET" && resource === "events" && key && !action) return sendJson(200, eventBy(key)?.value ?? fail(404));
		if (route === "POST /events") {
			const { topic, data } = await input(req) ?? {};
			if (!text(topic) || !object(data)) fail(400);
			const entry = { value: { id: id(), topic, data, createdAt: now() }, targets: db.channels.filter(t => t.topic === topic) };
			db.events.push(entry);
			flush();
			return sendJson(201, entry.value);
		}
		fail(404);
	}
	const server = createServer((req, res) => handle(req, res).catch(error => {
		res.writeHead(error.status ?? 500, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "Request failed" }));
	}));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return { url: "http://127.0.0.1:" + server.address().port, close: () => new Promise(done => server.close(done)) };
}
