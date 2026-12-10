/// <reference types="vite/client" />
import { env } from "cloudflare:workers";
import page from "./page.html?raw";
import { Minutes, minutesBrief, minutesSchema, writeMinutes, writeMinutesOpen, type Hints, type MinutesT, type Org } from "./minutes";
import { callback, currentUser, desktopHandoff, desktopLogout, login, logout, makeSignLink, signLink, staffByEmail, type User } from "./auth";
import { handleMcp } from "./mcp";
import { mailOn, outlookDraft, sheetOn, sweep, syncAction, tidyDaily, tidySheets, unsyncMeeting, zohoOn } from "./sync";

const WHISPER = "@cf/openai/whisper-large-v3-turbo";
export const json = (data: unknown, status = 200) => Response.json(data, { status });
export const err = (msg: string, status = 400) => json({ error: msg }, status);
export class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }
const background: Promise<unknown>[] = [];
const later = (p: Promise<unknown>) => { background.push(p.catch(e => console.error("background", e))); };

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS meetings (id TEXT PRIMARY KEY, title TEXT, date TEXT, created_at INTEGER,
	   status TEXT, error TEXT, minutes TEXT, cost REAL)`,
	`CREATE TABLE IF NOT EXISTS pieces (meeting_id TEXT, idx INTEGER, start_s REAL, end_s REAL, text TEXT,
	   PRIMARY KEY (meeting_id, idx))`,
	`CREATE TABLE IF NOT EXISTS actions (meeting_id TEXT, key TEXT, type TEXT, status TEXT, data TEXT,
	   PRIMARY KEY (meeting_id, key))`,
	`CREATE TABLE IF NOT EXISTS hints (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT, updated_at INTEGER)`,
	`CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, email TEXT, created_at INTEGER, expires_at INTEGER)`,
	`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT, exp INTEGER)`,
	`CREATE TABLE IF NOT EXISTS sign_links (token_hash TEXT PRIMARY KEY, email TEXT, created_by TEXT, created_at INTEGER, expires_at INTEGER)`,
	`CREATE TABLE IF NOT EXISTS staff_list (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT, updated_at INTEGER, updated_by TEXT)`,
	`CREATE TABLE IF NOT EXISTS sheet_done (tab TEXT, key TEXT, first_done INTEGER, PRIMARY KEY (tab, key))`,
];
// Columns added after the first release; existing meetings default to "everyone".
const MEETING_COLUMNS: Record<string, string> = {
	visibility: "TEXT DEFAULT 'everyone'", viewers: "TEXT DEFAULT '[]'", created_by: "TEXT DEFAULT ''",
	participants: "TEXT DEFAULT '[]'", last_piece_at: "INTEGER DEFAULT 0",
};
let schemaReady = false;
export async function db() {
	if (!schemaReady) {
		await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
		const cols = new Set((await env.DB.prepare("SELECT name FROM pragma_table_info('meetings')").all<{ name: string }>()).results.map(r => r.name));
		for (const [c, def] of Object.entries(MEETING_COLUMNS))
			if (!cols.has(c)) await env.DB.prepare(`ALTER TABLE meetings ADD COLUMN ${c} ${def}`).run();
		schemaReady = true;
	}
	return env.DB;
}

// The team list starts as ORG_CONFIG.staff. Once a manager edits it on the Team page it lives in D1 (staff_list),
// which then wins. loadStaff() runs at the start of every request and sweep so org() stays synchronous.
let staffOverride: Org["staff"] | null = null;
export async function loadStaff() {
	const r = await (await db()).prepare("SELECT data FROM staff_list WHERE id = 1").first<{ data: string }>();
	try { staffOverride = r ? JSON.parse(r.data) : null; } catch { staffOverride = null; }
}
export function org(): Org {
	let o: Org;
	try { o = JSON.parse(env.ORG_CONFIG); }
	catch { o = { org_name: "Our team", org_description: "a small organization", staff: [], vocabulary: [] }; }
	return staffOverride ? { ...o, staff: staffOverride } : o;
}

// ---------- access ----------
export type MeetingRow = { id: string; title: string; date: string; created_at: number; status: string; error: string | null;
	minutes: string | null; cost: number | null; visibility: string; viewers: string; created_by: string; participants: string;
	last_piece_at?: number };

// Who was in the meeting: staff (by email) and guests (name + company). Helps Claude assign owners.
export type Participant = { name: string; email?: string; role?: string; org?: string; guest: boolean };
const participantsOf = (m: { participants?: string | null }): Participant[] => { try { return JSON.parse(m.participants || "[]"); } catch { return []; } };
function cleanParticipants(o: Org, list: unknown): Participant[] {
	const out: Participant[] = [], seen = new Set<string>();
	const cut = (v: unknown, n = 80) => typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "";
	for (const raw of Array.isArray(list) ? list.slice(0, 30) : []) {
		const r = (typeof raw === "string" ? { email: raw } : raw || {}) as Record<string, unknown>;
		const s = typeof r.email === "string" ? staffByEmail(o, r.email) : undefined;
		if (s?.email) { if (!seen.has(s.email)) { seen.add(s.email); out.push({ name: s.name, email: s.email.toLowerCase(), role: s.role, guest: false }); } continue; }
		const name = cut(r.name), org = cut(r.org);
		if (name && !seen.has(`${name}|${org}`.toLowerCase())) { seen.add(`${name}|${org}`.toLowerCase()); out.push({ name, org, guest: true }); }
	}
	return out;
}

const viewersOf = (m: MeetingRow): string[] => { try { return JSON.parse(m.viewers || "[]"); } catch { return []; } };
export const canSee = (u: User, m: MeetingRow) =>
	u.all || m.visibility !== "private" || m.created_by === u.email || viewersOf(m).includes(u.email);
const canManage = (u: User, m: MeetingRow) => u.all || m.created_by === u.email;

// Only staff emails are accepted; the creator is always included in a private meeting.
function cleanAccess(o: Org, visibility: unknown, viewers: unknown, creator: string) {
	const vis = visibility === "private" ? "private" : "everyone";
	const list = (Array.isArray(viewers) ? viewers : []).map(v => String(v).toLowerCase()).filter(e => staffByEmail(o, e));
	if (vis === "private" && creator && staffByEmail(o, creator) && !list.includes(creator)) list.push(creator);
	return { visibility: vis, viewers: vis === "private" ? [...new Set(list)] : [] };
}

function accessInfo(o: Org, m: MeetingRow) {
	const name = (e: string) => staffByEmail(o, e)?.name || e;
	return {
		visibility: m.visibility || "everyone",
		viewers: viewersOf(m).map(e => ({ email: e, name: name(e) })),
		created_by: m.created_by ? { email: m.created_by, name: name(m.created_by) } : null,
		always_visible_to: o.staff.filter(s => s.access === "all").map(s => s.name),
	};
}

export async function loadMeeting(u: User, id: string) {
	const m = await (await db()).prepare("SELECT * FROM meetings WHERE id = ?").bind(id).first<MeetingRow>();
	if (!m || !canSee(u, m)) throw new HttpError(404, "Meeting not found"); // same answer for "hidden" and "missing"
	return m;
}

// ---------- meetings ----------
export async function createMeeting(u: User, b: { title?: string; date?: string; visibility?: string; viewers?: string[]; participants?: unknown }) {
	const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || "") ? b.date! : new Date().toISOString().slice(0, 10);
	const id = `${date}-${crypto.randomUUID().slice(0, 8)}`;
	const a = cleanAccess(org(), b.visibility, b.viewers, u.email);
	const participants = cleanParticipants(org(), b.participants);
	await (await db()).prepare(`INSERT INTO meetings (id, title, date, created_at, status, visibility, viewers, created_by, participants)
		VALUES (?, ?, ?, ?, 'recording', ?, ?, ?, ?)`)
		.bind(id, (b.title || "Meeting").slice(0, 120), date, Date.now(), a.visibility, JSON.stringify(a.viewers), u.email, JSON.stringify(participants)).run();
	return { id, ...a, participants };
}

export async function setAccess(u: User, id: string, b: { visibility?: string; viewers?: string[] }) {
	const m = await loadMeeting(u, id);
	if (!canManage(u, m)) throw new HttpError(403, "Only the person who started this meeting (or an admin) can change who sees it");
	const a = cleanAccess(org(), b.visibility, b.viewers, m.created_by);
	await (await db()).prepare("UPDATE meetings SET visibility = ?, viewers = ? WHERE id = ?").bind(a.visibility, JSON.stringify(a.viewers), id).run();
	return accessInfo(org(), { ...m, visibility: a.visibility, viewers: JSON.stringify(a.viewers) });
}

export async function updateMeeting(u: User, id: string, b: { title?: string; date?: string; participants?: unknown }) {
	const m = await loadMeeting(u, id);
	if (!canManage(u, m)) throw new HttpError(403, "Only the person who started this meeting (or an admin) can edit it");
	const title = typeof b.title === "string" && b.title.trim() ? b.title.trim().slice(0, 120) : m.title;
	const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || "") ? b.date! : m.date;
	const participants = Array.isArray(b.participants) ? cleanParticipants(org(), b.participants) : participantsOf(m);
	await (await db()).prepare("UPDATE meetings SET title = ?, date = ?, participants = ? WHERE id = ?")
		.bind(title, date, JSON.stringify(participants), id).run();
	return { id, title, date, participants };
}

// The person who recorded it, or a manager. Accepted tasks are removed from Zoho and the Time Task Plan too.
export async function deleteMeeting(u: User, id: string) {
	const m = await loadMeeting(u, id);
	if (!canManage(u, m)) throw new HttpError(403, "Only the person who recorded this meeting (or a manager) can delete it");
	const d = await db();
	if (zohoOn() || sheetOn()) await unsyncMeeting(d, org(), m);
	await d.batch(["actions", "pieces"].map(t => d.prepare(`DELETE FROM ${t} WHERE meeting_id = ?`).bind(id))
		.concat(d.prepare("DELETE FROM meetings WHERE id = ?").bind(id)));
	return { deleted: id };
}

// One ~1-minute piece of audio: body = base64 WAV (16 kHz mono) as plain text, so the Worker does no heavy work.
async function addPiece(req: Request, u: User, id: string, idx: number) {
	await loadMeeting(u, id);
	const url = new URL(req.url);
	const start = Number(url.searchParams.get("start") || 0), end = Number(url.searchParams.get("end") || 0);
	const prev = (url.searchParams.get("prev") || "").slice(-200);
	const audio = await req.text();
	if (!audio || audio.length > 12_000_000) return err("Audio piece missing or too large");
	const o = org();
	const names = o.staff.map(s => s.name).join(", ");
	const prompt = `${o.org_name} staff meeting with ${names}. Topics: ${o.vocabulary.join(", ")}. ${prev}`.slice(0, 800);
	// Cloudflare Whisper first (free daily allowance); Groq Whisper if it fails or ?engine=groq forces it.
	let text = "", engine = "cloudflare", cfError = "";
	if (url.searchParams.get("engine") !== "groq") {
		try {
			const out = await env.AI.run(WHISPER, {
				audio, language: "en", task: "transcribe", initial_prompt: prompt,
				vad_filter: true, condition_on_previous_text: false,
			}) as { text?: string };
			text = (out.text || "").trim();
		} catch (e) {
			cfError = e instanceof Error ? e.message : String(e);
		}
	}
	if (url.searchParams.get("engine") === "groq" || cfError) {
		if (!env.GROQ_API_KEY) return err(`Transcription failed: ${cfError || "no Groq key set"}`, 502);
		text = await groqTranscribe(audio, `Staff meeting with ${names}. ${prev}`);
		engine = "groq";
	}
	const d = await db();
	await d.batch([
		d.prepare("INSERT OR REPLACE INTO pieces (meeting_id, idx, start_s, end_s, text) VALUES (?, ?, ?, ?, ?)").bind(id, idx, start, end, text),
		d.prepare("UPDATE meetings SET last_piece_at = ? WHERE id = ?").bind(Date.now(), id),
	]);
	return json({ idx, text, engine });
}

// Groq's hosted Whisper (OpenAI-compatible). Tested 2026-11-10: a short names-only prompt beats the long one,
// and turbo spelled staff names better than full large-v3.
async function groqTranscribe(audioB64: string, prompt: string) {
	const fromB64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
	const bytes = fromB64 ? fromB64(audioB64) : Uint8Array.from(atob(audioB64), c => c.charCodeAt(0));
	const form = new FormData();
	form.append("file", new Blob([bytes], { type: "audio/wav" }), "piece.wav");
	form.append("model", env.GROQ_MODEL || "whisper-large-v3-turbo");
	form.append("language", "en");
	form.append("temperature", "0");
	form.append("response_format", "json");
	form.append("prompt", prompt.slice(0, 500)); // Groq caps the prompt at 224 tokens
	let last = "";
	for (let attempt = 0; attempt < 2; attempt++) {
		const r = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
			method: "POST", headers: { authorization: `Bearer ${env.GROQ_API_KEY}` }, body: form,
		});
		if (r.ok) return ((await r.json<{ text?: string }>()).text || "").trim();
		last = `Groq ${r.status}: ${(await r.text()).slice(0, 200)}`;
		if (r.status !== 429 && r.status < 500) break;
		await new Promise(res => setTimeout(res, 2000));
	}
	throw new Error(last);
}

// Who writes the minutes (MINUTES_MODE):
// "open" (default): the Worker calls gpt-oss-120b, an open-weights model on Cloudflare Workers AI (Groq as backup).
//   No Claude tokens; about 1-2 cents a meeting.
// "claude-code": the meeting waits in a queue and Claude Code writes them through the MCP tools
//   get_minutes_brief / save_minutes (uses the team's Claude subscription).
// "api": the Worker calls the Claude API itself (needs ANTHROPIC_API_KEY and API credit).
const minutesMode = () => {
	const m = (env.MINUTES_MODE as string) || "open";
	if (m === "api" && !env.ANTHROPIC_API_KEY) return "claude-code";
	return m === "api" || m === "claude-code" ? m : "open";
};
async function writeWith(mode: string, model: string | undefined, ...args: Parameters<typeof minutesBrief>) {
	return mode === "api" ? writeMinutes(env.ANTHROPIC_API_KEY, ...args)
		: writeMinutesOpen(env.AI, (env as any).GROQ_API_KEY || undefined, model || (env as any).OPEN_MODEL || "", ...args);
}

async function transcriptOf(id: string) {
	return (await (await db()).prepare("SELECT start_s, text FROM pieces WHERE meeting_id = ? ORDER BY idx").bind(id)
		.all<{ start_s: number; text: string }>()).results.filter(p => p.text);
}
async function keptActions(id: string) {
	return (await (await db()).prepare("SELECT key, type, data FROM actions WHERE meeting_id=? AND status NOT IN ('pending','skipped')")
		.bind(id).all<{ key: string; type: string; data: string }>()).results;
}
const keptTitlesOf = (kept: { type: string; data: string }[]) =>
	kept.filter(k => k.type === "task").map(k => { const x = JSON.parse(k.data); return `${x.task} (${x.owner})`; });

export async function finish(u: User, id: string) {
	const m = await loadMeeting(u, id);
	const d = await db();
	const pieces = await transcriptOf(id);
	if (!pieces.length) {
		await d.prepare("UPDATE meetings SET status='error', error=? WHERE id=?").bind("Nothing was heard in the recording.", id).run();
		throw new HttpError(400, "Nothing was heard in the recording.");
	}
	const mode = minutesMode();
	if (mode === "claude-code") {
		await d.prepare("UPDATE meetings SET status='waiting', error=NULL WHERE id=?").bind(id).run();
		return { ok: true, waiting: true, message: "Queued: Claude Code will write the minutes." };
	}
	await d.prepare("UPDATE meetings SET status='processing', error=NULL WHERE id=?").bind(id).run();
	try {
		const kept = await keptActions(id);
		const { minutes, cost } = await writeWith(mode, undefined, org(), m.title, m.date, pieces, await getHints(), participantsOf(m), keptTitlesOf(kept));
		return await storeMinutes(id, minutes, cost, kept);
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		await d.prepare("UPDATE meetings SET status='error', error=? WHERE id=?").bind(`Minutes failed: ${msg}`.slice(0, 500), id).run();
		throw new HttpError(502, `Minutes failed: ${msg}`);
	}
}

async function storeMinutes(id: string, minutes: MinutesT, cost: number, kept: { key: string }[]) {
	const d = await db();
	const used = new Set(kept.map(k => k.key));
	const fresh = buildActions(minutes, id).map(a => {
		if (!used.has(a.key) || a.key === "EMAIL") { used.add(a.key); return a; }
		const prefix = a.key.replace(/\d+$/, ""); let n = 1;
		while (used.has(`${prefix}${n}`)) n++;
		used.add(`${prefix}${n}`); return { ...a, key: `${prefix}${n}` };
	});
	await d.batch([
		d.prepare("UPDATE meetings SET status='ready', error=NULL, minutes=?, cost=? WHERE id=?").bind(JSON.stringify(minutes), cost, id),
		d.prepare("DELETE FROM actions WHERE meeting_id=? AND status IN ('pending','skipped')").bind(id),
		...fresh.map(a => d.prepare(
			"INSERT OR IGNORE INTO actions (meeting_id, key, type, status, data) VALUES (?, ?, ?, 'pending', ?)")
			.bind(id, a.key, a.type, JSON.stringify(a.data))),
	]);
	return { ok: true, cost, tasks: minutes.action_items.length };
}

// ---------- Claude Code writes the minutes (MCP) ----------
export async function minutesQueue(u: User) {
	return (await listMeetings(u, 50)).filter(m => m.status === "waiting" || m.status === "error")
		.map(m => ({ id: m.id, title: m.title, date: m.date, status: m.status }));
}
// Admin test: write minutes for a meeting with the open model (or ?mode=api) and return them WITHOUT saving.
export async function previewMinutes(u: User, id: string, mode = "open", model?: string) {
	if (!u.admin) throw new HttpError(403, "Admins only");
	const m = await loadMeeting(u, id);
	const pieces = await transcriptOf(id);
	if (!pieces.length) throw new HttpError(400, "This meeting has no transcript.");
	const t = Date.now();
	const r = await writeWith(mode, model, org(), m.title, m.date, pieces, await getHints(), participantsOf(m), []);
	return { ...r, seconds: Math.round((Date.now() - t) / 1000) };
}
export async function getMinutesBrief(u: User, id: string) {
	const m = await loadMeeting(u, id);
	const pieces = await transcriptOf(id);
	if (!pieces.length) throw new HttpError(400, "This meeting has no transcript.");
	const brief = minutesBrief(org(), m.title, m.date, pieces, await getHints(), participantsOf(m), keptTitlesOf(await keptActions(id)));
	return {
		how: "Follow `system` exactly, read `user` (meeting details and transcript), then call save_minutes with one JSON object that matches `schema`. Work from the transcript only.",
		system: brief.system, user: brief.user, schema: minutesSchema(),
	};
}
export async function saveMinutes(u: User, id: string, raw: unknown) {
	if (!u.admin) throw new HttpError(403, "Admins only");
	await loadMeeting(u, id);
	const parsed = Minutes.safeParse(typeof raw === "string" ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : raw);
	if (!parsed.success) throw new HttpError(400, `Minutes don't match the schema: ${parsed.error.issues.slice(0, 5).map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
	return storeMinutes(id, parsed.data, 0, await keptActions(id));
}

// Name hints (current leads, students, employers) are pushed from the CRM by an admin; one row, replaced whole.
export async function getHints(): Promise<Hints | null> {
	const r = await (await db()).prepare("SELECT data FROM hints WHERE id = 1").first<{ data: string }>();
	try { return r ? JSON.parse(r.data) : null; } catch { return null; }
}

export async function putHints(u: User, b: Partial<Hints> | null) {
	if (!u.admin) throw new HttpError(403, "Admins only");
	const clean = (s: unknown) => typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, 120) : "";
	const people = (Array.isArray(b?.people) ? b!.people : []).map(p => ({ name: clean(p?.name), note: clean(p?.note) }))
		.filter(p => p.name).slice(0, 2000);
	const employers = (Array.isArray(b?.employers) ? b!.employers : []).map(clean).filter(Boolean).slice(0, 2000);
	if (!people.length && !employers.length) throw new HttpError(400, "Send { people: [{name, note}], employers: [name] }");
	await (await db()).prepare("INSERT OR REPLACE INTO hints (id, data, updated_at) VALUES (1, ?, ?)")
		.bind(JSON.stringify({ people, employers }), Date.now()).run();
	return { people: people.length, employers: employers.length };
}

// The recap email ends with a link to the meeting and a "*Claude generated" line, just above "Thanks,".
export function recapWithFooter(body: string, id: string) {
	const link = `${appOrigin()}/#/m/${encodeURIComponent(id)}`;
	const main = body.replace(/\s*Thanks,?\s*$/i, "").trimEnd();
	return `${main}\n\nMeeting notes: ${link}\n\n*Claude generated\n\nThanks,`;
}

function buildActions(mn: MinutesT, id: string) {
	const out: { key: string; type: string; data: unknown }[] = [];
	for (const a of mn.action_items) out.push({ key: a.id, type: "task", data: a });
	mn.follow_up_meetings.forEach((f, i) => out.push({ key: `F${i + 1}`, type: "meeting", data: f }));
	out.push({ key: "EMAIL", type: "email", data: { subject: mn.recap_email_subject, body: recapWithFooter(mn.recap_email_body, id) } });
	return out;
}

export async function listMeetings(u: User, limit = 100, status?: string) {
	const r = await (await db()).prepare(`SELECT m.id, m.title, m.date, m.status, m.created_at, m.visibility, m.viewers, m.created_by,
	   (SELECT COUNT(*) FROM actions a WHERE a.meeting_id = m.id AND a.type='task') AS tasks,
	   (SELECT COUNT(*) FROM actions a WHERE a.meeting_id = m.id AND a.status='approved') AS approved
	   FROM meetings m ORDER BY m.created_at DESC LIMIT 500`).all<MeetingRow & { tasks: number; approved: number }>();
	const o = org();
	return r.results.filter(m => canSee(u, m) && (!status || m.status === status)).slice(0, limit)
		.map(m => { const { viewers: _v, created_by: _c, participants: _p, ...rest } = m;
			return { ...rest, participants: participantsOf(m), access: accessInfo(o, m), can_manage: canManage(u, m) }; });
}

export async function getMeeting(u: User, id: string) {
	const m = await loadMeeting(u, id);
	const d = await db();
	const pieces = (await d.prepare("SELECT idx, start_s, end_s, text FROM pieces WHERE meeting_id=? ORDER BY idx").bind(id).all()).results;
	const actions = (await d.prepare("SELECT key, type, status, data FROM actions WHERE meeting_id=? ORDER BY rowid").bind(id).all<{ key: string; type: string; status: string; data: string }>())
		.results.map(a => { const x = JSON.parse(a.data); return { key: a.key, type: a.type, status: a.status, ...x, can_decide: canDecide(u, m, a.type, x) }; });
	const { viewers: _v, created_by: _c, participants: _p, ...rest } = m;
	return { ...rest, participants: participantsOf(m), minutes: m.minutes ? JSON.parse(m.minutes) : null, pieces, actions,
		access: accessInfo(org(), m), can_manage: canManage(u, m) };
}

// Who may accept, skip or (once accepted) edit an item:
//   task → its owner, or anyone with full access;  follow-up meeting → a staff attendee, the meeting's creator or full access;
//   recap email → the meeting's creator or full access.  While an item is pending, anyone who can see it may fix its fields.
// "done" is set by the owner in the app or pulled from Zoho. created / draft / sent are set by Claude Code (admin key).
const STAFF_STATUSES = ["pending", "approved", "skipped", "done"], DONE_STATUSES = ["created", "draft", "sent"];
const EDITABLE = ["task", "owner", "due_date", "priority", "title", "date", "start_time", "subject", "body", "to"];
const ADMIN_FIELDS = ["zoho_id", "outlook_url", "event_id", "done_at", "note"];
const staffByName = (o: Org, name: string) => o.staff.find(s => s.name === name);
const leaders = () => org().staff.filter(s => s.access === "all").map(s => s.name.split(" ")[0]).join(", ") || "a manager";

export function canDecide(u: User, m: MeetingRow, type: string, data: Record<string, any>) {
	if (u.all) return true;
	const o = org();
	if (type === "task") return staffByName(o, data.owner)?.email === u.email;
	if (type === "meeting") return m.created_by === u.email || (data.attendees || []).some((a: string) =>
		a === u.name || a.split(" ")[0] === u.name.split(" ")[0]);
	return m.created_by === u.email;
}
function waitingFor(type: string, data: Record<string, any>) {
	if (type === "task") return data.owner && data.owner !== "Unassigned" ? data.owner : "an owner to be picked";
	return type === "meeting" ? "an attendee" : "the person who recorded it";
}

export async function updateAction(u: User, id: string, key: string, b: Record<string, unknown>) {
	const m = await loadMeeting(u, id);
	const d = await db();
	const row = await d.prepare("SELECT type, status, data FROM actions WHERE meeting_id=? AND key=?").bind(id, key).first<{ type: string; status: string; data: string }>();
	if (!row) throw new HttpError(404, "Action not found");
	if (DONE_STATUSES.includes(row.status) && !u.admin) throw new HttpError(409, "Already done");
	const data = JSON.parse(row.data), o = org();
	const before = JSON.stringify(data);
	const mayDecide = canDecide(u, m, row.type, data);
	const editing = EDITABLE.some(f => b[f] !== undefined);
	if (editing && row.status !== "pending" && !mayDecide)
		throw new HttpError(403, `Only ${waitingFor(row.type, data)} (or ${leaders()}) can change this once it's accepted`);
	for (const f of EDITABLE) {
		if (typeof b[f] === "string") data[f] = (b[f] as string).slice(0, 5000);
		else if (f === "to" && Array.isArray(b[f])) data[f] = (b[f] as unknown[]).map(String).slice(0, 50);
	}
	if (u.admin) for (const f of ADMIN_FIELDS) if (typeof b[f] === "string") data[f] = (b[f] as string).slice(0, 2000);
	let status = row.status;
	const asked = b.status as string | undefined;
	const allowed = u.admin ? [...STAFF_STATUSES, ...DONE_STATUSES] : STAFF_STATUSES;
	if (asked && allowed.includes(asked) && asked !== row.status) {
		if (row.type === "task" && !staffByName(o, data.owner)?.email && ["approved", "done"].includes(asked))
			throw new HttpError(400, "Pick a staff owner first. Tasks for guests: assign the staff member who follows up.");
		if (!canDecide(u, m, row.type, data)) throw new HttpError(403, `Waiting for ${waitingFor(row.type, data)} to accept this (or ${leaders()})`);
		if (row.type === "task" && ["approved", "done"].includes(asked) && !staffByName(o, data.owner)?.email)
			throw new HttpError(400, "Pick a staff owner first. Tasks for guests: assign the staff member who follows up.");
		status = asked;
	}
	// Handing an accepted task to someone else sends it back: the new owner has to accept it.
	const ownerChanged = typeof b.owner === "string" && JSON.parse(before).owner !== data.owner;
	if (ownerChanged && ["approved", "done"].includes(status) && !(asked === "approved" && canDecide(u, m, row.type, data))) status = "pending";
	if (status === "approved" && row.status !== "approved") { data.accepted_by = u.name; data.accepted_at = new Date().toISOString(); }
	if (status === "done" && !data.done_at) { data.done_at = new Date().toISOString(); data.done_in = "app"; }
	if (status !== "done" && row.status === "done") { data.done_at = ""; data.done_in = ""; }
	if (DONE_STATUSES.includes(status) && !data.done_at) data.done_at = new Date().toISOString();
	// Accepting a recap email puts it straight into the accepter's Outlook Drafts (never sent from here).
	if (row.type === "email" && status === "approved" && row.status !== "approved" && mailOn()) {
		const mailbox = u.email.includes("@") ? u.email : m.created_by;
		const to = Array.isArray(data.to) && data.to.length ? data.to as string[]
			: participantsOf(m).filter(p => !p.guest && p.email && p.email !== mailbox).map(p => p.email!);
		try {
			Object.assign(data, await outlookDraft(d, mailbox, { subject: data.subject || m.title, body: data.body || "", to, draft_id: data.draft_id }));
			Object.assign(data, { draft_error: "", drafted_in: mailbox, to, done_at: new Date().toISOString() });
			status = "draft";
		} catch (e) { data.draft_error = e instanceof Error ? e.message : String(e); }
	}
	const changed = status !== row.status || JSON.stringify(data) !== before;
	if (changed) data.rev = Number(data.rev || 0) + 1;   // the sync compares this with the last version it pushed
	await d.prepare("UPDATE actions SET status=?, data=? WHERE meeting_id=? AND key=?").bind(status, JSON.stringify(data), id, key).run();
	if (changed && ["task", "meeting"].includes(row.type) && (zohoOn() || sheetOn()))
		later(syncAction(d, o, m, { meeting_id: id, key, type: row.type, status, data: JSON.stringify(data) }, { approverEmail: u.email }));
	delete data.sync_lock;
	return { key, status, ...data, can_decide: canDecide(u, m, row.type, data) };
}

// Tasks owned by the caller across every meeting they can see: their to-do list.
export async function myTasks(u: User) {
	const rows = (await (await db()).prepare(`SELECT m.*, a.meeting_id, a.key, a.type, a.status, a.data
		FROM actions a JOIN meetings m ON m.id = a.meeting_id WHERE a.type = 'task' AND a.status IN ('pending','approved','done')
		AND json_extract(a.data,'$.owner') = ? ORDER BY m.created_at DESC, a.rowid`).bind(u.name)
		.all<{ meeting_id: string; key: string; type: string; status: string; data: string } & MeetingRow>()).results;
	return rows.filter(r => canSee(u, r) && (r.status !== "done" || Date.now() - Date.parse(JSON.parse(r.data).done_at || 0) < 14 * 864e5))
		.map(r => ({ meeting_id: r.meeting_id, meeting_title: r.title, meeting_date: r.date, key: r.key, status: r.status, ...JSON.parse(r.data), can_decide: true }));
}

// Approved items across every meeting the caller can see, oldest first: the to-do list for Claude Code.
export async function approvedActions(u: User) {
	const d = await db();
	const rows = (await d.prepare(`SELECT a.meeting_id, a.key, a.type, a.status, a.data, m.title, m.date, m.visibility, m.viewers, m.created_by
		FROM actions a JOIN meetings m ON m.id = a.meeting_id WHERE a.status = 'approved'
		AND NOT (a.type IN ('task','meeting') AND COALESCE(json_extract(a.data,'$.zoho_id'),'') <> '')
		ORDER BY m.created_at, a.rowid`)
		.all<{ meeting_id: string; key: string; type: string; status: string; data: string } & MeetingRow>()).results;
	const o = org();
	return rows.filter(r => canSee(u, r)).map(r => ({
		meeting_id: r.meeting_id, meeting_title: r.title, meeting_date: r.date, key: r.key, type: r.type, status: r.status,
		visibility: r.visibility || "everyone", viewers: accessInfo(o, r).viewers, ...JSON.parse(r.data),
	}));
}

export function staffList() {
	return org().staff.map(s => ({ name: s.name, role: s.role, email: s.email || "", sees_all: s.access === "all" }));
}

// ---------- team list (managers with full access only) ----------
export const appOrigin = (req?: Request) => (env.APP_URL || (req ? new URL(req.url).origin : "")).replace(/\/+$/, "");
type Staff = Org["staff"][number];
const lower = (e?: string) => (e || "").trim().toLowerCase();
function needAdmin(u: User) { if (!u.admin) throw new HttpError(403, "Only managers who see every meeting can change the team list."); }
export function teamList(u: User) {
	needAdmin(u);
	return org().staff.map(s => ({ name: s.name, role: s.role, email: s.email || "", aliases: s.aliases || [],
		sees_all: s.access === "all", sheet_tab: s.sheet_tab || "" }));
}
async function writeStaff(u: User, staff: Staff[]) {
	if (!staff.some(s => s.access === "all" && s.email)) throw new HttpError(400, "Keep at least one person who sees every meeting.");
	await (await db()).prepare("INSERT OR REPLACE INTO staff_list (id, data, updated_at, updated_by) VALUES (1, ?, ?, ?)")
		.bind(JSON.stringify(staff), Date.now(), u.email).run();
	staffOverride = staff;
	return teamList(u);
}
// Add someone, or change an existing person (found by original_email, else email). The name can't change once
// added: tasks point at owners by name. To fix a name, remove the person and add them again.
export async function saveStaff(u: User, b: Record<string, unknown>) {
	needAdmin(u);
	const cut = (v: unknown, n = 80) => typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "";
	const original = lower(cut(b.original_email, 120));
	const email = lower(cut(b.email, 120)) || original; // changing someone without a new email keeps theirs
	if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, "Enter a valid email. It must be the one they sign in to Zoho with.");
	const staff = [...org().staff];
	const i = staff.findIndex(s => lower(s.email) === (original || email));
	const name = i >= 0 ? staff[i].name : cut(b.name);
	if (!name || !/\s/.test(name)) throw new HttpError(400, "Enter their full name (first and last).");
	if (staff.some((s, j) => j !== i && s.name.toLowerCase() === name.toLowerCase())) throw new HttpError(400, `${name} is already on the team.`);
	if (staff.some((s, j) => j !== i && lower(s.email) === email)) throw new HttpError(400, `${email} is already on the team.`);
	// When changing someone, a field left out keeps its current value.
	const was = i >= 0 ? staff[i] : undefined, given = (k: string) => b[k] !== undefined && b[k] !== null;
	const rawAliases = !given("aliases") ? was?.aliases || [] : Array.isArray(b.aliases) ? b.aliases : String(b.aliases).split(",");
	const aliases = [...new Set(rawAliases.map(a => cut(a, 40)).filter(Boolean))].slice(0, 10);
	const all = given("sees_all") || given("access") ? b.sees_all === true || b.access === "all" : was?.access === "all";
	if (i >= 0 && lower(staff[i].email) === u.email && staff[i].access === "all" && !all)
		throw new HttpError(400, "You can't take away your own full access. Ask another manager.");
	const sheet_tab = (given("sheet_tab") ? cut(b.sheet_tab, 31) : was?.sheet_tab || "").replace(/[\\/?*:[\]]/g, "");
	const entry: Staff = { name, role: (given("role") ? cut(b.role) : was?.role) || "Staff", ...(aliases.length ? { aliases } : {}), email,
		...(all ? { access: "all" as const } : {}), ...(sheet_tab ? { sheet_tab } : {}) };
	if (i >= 0) staff[i] = entry; else staff.push(entry);
	const out = await writeStaff(u, staff);
	// A changed email signs the old address out everywhere.
	if (i >= 0 && original && original !== email)
		await (await db()).prepare("DELETE FROM sessions WHERE email = ?").bind(original).run();
	return out;
}
export async function removeStaff(u: User, emailIn: string) {
	needAdmin(u);
	const email = lower(emailIn);
	if (email === u.email) throw new HttpError(400, "You can't remove yourself. Ask another manager.");
	const staff = org().staff;
	if (!staff.some(s => lower(s.email) === email)) throw new HttpError(404, `${email} isn't on the team.`);
	const out = await writeStaff(u, staff.filter(s => lower(s.email) !== email));
	const d = await db(); // signs them out everywhere, desktop app too, and cancels any sign-in link
	await d.batch([d.prepare("DELETE FROM sessions WHERE email = ?").bind(email), d.prepare("DELETE FROM sign_links WHERE email = ?").bind(email)]);
	return out;
}
// A one-time sign-in link for someone on the team (for staff without a Zoho account). Replaces any older link.
export async function staffSignLink(u: User, emailIn: string, origin: string) {
	needAdmin(u);
	const s = staffByEmail(org(), emailIn);
	if (!s?.email) throw new HttpError(404, `${emailIn} isn't on the team.`);
	return { name: s.name, email: s.email, ...(await makeSignLink(await db(), origin, s.email.toLowerCase(), u.email)) };
}

// ---------- router ----------
async function api(req: Request, u: User, p: string) {
	const body = async () => req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
	let m: RegExpMatchArray | null;
	if (p === "/api/check" || p === "/api/me")
		return json({ ok: true, org_name: org().org_name, staff: staffList(), me: { name: u.name, email: u.email, sees_all: u.all, admin: u.admin },
			sync: { zoho: zohoOn(), sheet: sheetOn() } });
	if (p === "/api/hints" && req.method === "PUT") return json(await putHints(u, await body() as Partial<Hints>));
	if (p === "/api/hints" && req.method === "GET") {
		const h = await getHints();
		return json({ people: h?.people?.length || 0, employers: h?.employers?.length || 0 });
	}
	if (p === "/api/meetings" && req.method === "GET") return json(await listMeetings(u));
	if (p === "/api/meetings" && req.method === "POST") return json(await createMeeting(u, await body()));
	if (p === "/api/actions/approved" && req.method === "GET") return json(await approvedActions(u));
	if (p === "/api/my-tasks" && req.method === "GET") return json(await myTasks(u));
	if (p === "/api/staff" && req.method === "GET") return json(teamList(u));
	if (p === "/api/staff" && req.method === "POST") return json(await saveStaff(u, await body()));
	if ((m = p.match(/^\/api\/staff\/([^/]+)\/link$/)) && req.method === "POST")
		return json(await staffSignLink(u, decodeURIComponent(m[1]), appOrigin(req)));
	if ((m = p.match(/^\/api\/staff\/([^/]+)$/)) && req.method === "DELETE") return json(await removeStaff(u, decodeURIComponent(m[1])));
	if ((m = p.match(/^\/api\/meetings\/([\w-]+)$/))) {
		if (req.method === "GET") return json(await getMeeting(u, m[1]));
		if (req.method === "PATCH") return json(await updateMeeting(u, m[1], await body()));
		if (req.method === "DELETE") return json(await deleteMeeting(u, m[1]));
	}
	if ((m = p.match(/^\/api\/meetings\/([\w-]+)\/access$/)) && req.method === "POST") return json(await setAccess(u, m[1], await body()));
	if ((m = p.match(/^\/api\/meetings\/([\w-]+)\/pieces\/(\d+)$/)) && req.method === "POST") return addPiece(req, u, m[1], Number(m[2]));
	if ((m = p.match(/^\/api\/meetings\/([\w-]+)\/finish$/)) && req.method === "POST") return json(await finish(u, m[1]));
	if ((m = p.match(/^\/api\/meetings\/([\w-]+)\/preview-minutes$/)) && req.method === "POST")
		{ const q = new URL(req.url).searchParams; return json(await previewMinutes(u, m[1], q.get("mode") || "open", q.get("model") || undefined)); }
	if ((m = p.match(/^\/api\/meetings\/([\w-]+)\/actions\/([\w-]+)$/)) && req.method === "POST") return json(await updateAction(u, m[1], m[2], await body()));
	return err("Unknown route", 404);
}

// A recording nobody stopped (tab closed, laptop shut): after 2 hours with no new audio, write the minutes anyway.
const STALE_MS = 2 * 3600_000;
async function finishStale() {
	const d = await db();
	const stale = (await d.prepare(`SELECT id FROM meetings WHERE status = 'recording'
		AND MAX(created_at, COALESCE(last_piece_at, 0)) < ? LIMIT 5`).bind(Date.now() - STALE_MS).all<{ id: string }>()).results;
	const robot: User = { email: "auto-finish", name: "Auto finish", all: true, admin: false };
	let finished = 0;
	for (const { id } of stale) { try { await finish(robot, id); finished++; } catch (e) { console.error("auto-finish", id, e); } }
	return finished;
}

// Minutes that failed on the model (e.g. Workers AI's free daily allowance ran out, it resets at 00:00 UTC):
// try again once an hour (the first sweep of each hour) for meetings up to 3 days old, 3 at a time.
async function retryFailedMinutes() {
	if (minutesMode() === "claude-code" || new Date().getUTCMinutes() >= 15) return 0;
	const failed = (await (await db()).prepare(`SELECT id FROM meetings WHERE status = 'error' AND error LIKE 'Minutes failed:%'
		AND created_at > ? ORDER BY created_at DESC LIMIT 3`).bind(Date.now() - 3 * 86400_000).all<{ id: string }>()).results;
	const robot: User = { email: "auto-retry", name: "Auto retry", all: true, admin: false };
	let ok = 0;
	for (const { id } of failed) { try { await finish(robot, id); ok++; } catch (e) { console.error("minutes retry", id, e); } }
	return ok;
}

export async function runSweep() {
	await loadStaff();
	const auto_finished = await finishStale();
	const minutes_retried = await retryFailedMinutes();
	const out = { ...(await sweep(await db(), org())), auto_finished, minutes_retried };
	try { if (await tidyDaily(await db())) return { ...out, sheet_tidied: true }; }
	catch (e) { console.error("tidy", e); }
	return out;
}
/** Admins: hide finished Time Task Plan rows now (dry_run, the default, lists what would change). */
export async function tidyNow(u: User, b: Record<string, unknown>) {
	if (!u.admin) throw new HttpError(403, "Admins only");
	return tidySheets(await db(), { dryRun: b.dry_run !== false, testText: typeof b.test_text === "string" ? b.test_text : undefined,
		testDays: typeof b.test_days === "number" ? b.test_days : undefined });
}

export default {
	async scheduled(_c: ScheduledController, _e: unknown, ctx: ExecutionContext) { ctx.waitUntil(runSweep()); },
	async fetch(req: Request, _e: unknown, ctx: ExecutionContext) {
		background.length = 0;
		const res = await handle(req);
		if (background.length) ctx.waitUntil(Promise.allSettled(background.splice(0)));
		return res;
	},
} satisfies ExportedHandler;

async function handle(req: Request) {
	{
		const url = new URL(req.url);
		const p = url.pathname;
		try {
			if (p === "/" || p === "/index.html")
				return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
			if (p === "/auth/login") return login(req);
			if (p.startsWith("/auth/") || p === "/mcp" || p.startsWith("/api/")) await loadStaff();
			if (p === "/auth/callback") return callback(req, await db(), org());
			if (p === "/auth/logout") return logout(req, await db());
			if (p === "/auth/link") return signLink(req, await db(), org());
			if (p === "/auth/desktop") return desktopHandoff(req, await db(), org());
			if (p === "/api/desktop/logout" && req.method === "POST") return desktopLogout(req, await db());
			if (p !== "/mcp" && !p.startsWith("/api/")) return new Response("Not found", { status: 404 });
			const u = await currentUser(req, await db(), org());
			if (p === "/mcp") return handleMcp(req, u);
			if (!u) return err("Please sign in", 401);
			return await api(req, u, p);
		} catch (e) {
			if (e instanceof HttpError) return err(e.message, e.status);
			return err(e instanceof Error ? e.message : String(e), 500);
		}
	}
}
