// Keeps accepted meeting actions in step with Zoho CRM and the staff Time Task Plan workbook (SharePoint Excel).
//   accepted task      → Zoho CRM Task (owner = that person, Zoho emails them) + a row in their TTP tab
//   edited             → both updated;  owner changed → old row removed, new owner re-accepts
//   skipped / undone   → Zoho task deleted, row removed;  meeting deleted → same for all its items
//   marked done (app)  → Zoho task Completed, row "Done";  completed in Zoho → app + row "Done" (15-min sweep)
//   accepted follow-up → Zoho CRM Event with the staff attendees invited
//   tabs in TTP_CLEANUP_TABS → once a day, rows marked Done are hidden and deleted 30 days later (tidySheets below)
// Each side is optional: with no Zoho or Microsoft keys set, that side is simply skipped.
import { env } from "cloudflare:workers";
import type { Org } from "./minutes";

type Staff = Org["staff"][number];
export type ActionRow = { meeting_id: string; key: string; type: string; status: string; data: string };
type MeetingInfo = { id: string; title: string; date: string; participants?: string };
type Data = Record<string, any>;

const has = (...v: (string | undefined)[]) => v.every(x => !!x && x.trim() !== "");
export const zohoOn = () => has(env.ZOHO_SELF_CLIENT_ID, env.ZOHO_SELF_CLIENT_SECRET, env.ZOHO_REFRESH_TOKEN);
export const sheetOn = () => has(env.MS_TENANT_ID, env.MS_CLIENT_ID, env.MS_CLIENT_SECRET, env.MS_TTP_DRIVE_ID, env.MS_TTP_ITEM_ID);
const appUrl = () => (env.APP_URL || "").replace(/\/$/, "");
const crmApi = () => (env.ZOHO_CRM_API || "https://www.zohoapis.com").replace(/\/$/, "");

// ---------- small key/value cache in D1 (access tokens, user list) ----------
async function cacheGet(db: D1Database, k: string) {
	const r = await db.prepare("SELECT v, exp FROM kv WHERE k = ?").bind(k).first<{ v: string; exp: number }>();
	return r && r.exp > Date.now() ? r.v : null;
}
const cachePut = (db: D1Database, k: string, v: string, ttlMs: number) =>
	db.prepare("INSERT OR REPLACE INTO kv (k, v, exp) VALUES (?, ?, ?)").bind(k, v, Date.now() + ttlMs).run();

// ---------- Zoho CRM ----------
async function zohoToken(db: D1Database) {
	const hit = await cacheGet(db, "zoho_token");
	if (hit) return hit;
	const r = await fetch("https://accounts.zoho.com/oauth/v2/token", { method: "POST", body: new URLSearchParams({
		grant_type: "refresh_token", refresh_token: env.ZOHO_REFRESH_TOKEN,
		client_id: env.ZOHO_SELF_CLIENT_ID, client_secret: env.ZOHO_SELF_CLIENT_SECRET,
	}) });
	const j = await r.json<{ access_token?: string; expires_in?: number; error?: string }>();
	if (!j.access_token) throw new Error(`Zoho sign-in failed: ${j.error || r.status}`);
	await cachePut(db, "zoho_token", j.access_token, ((j.expires_in || 3600) - 300) * 1000);
	return j.access_token;
}
async function zoho(db: D1Database, method: string, path: string, body?: unknown) {
	const r = await fetch(`${crmApi()}/crm/v8${path}`, {
		method, headers: { authorization: `Zoho-oauthtoken ${await zohoToken(db)}`, "content-type": "application/json" },
		body: body ? JSON.stringify(body) : undefined,
	});
	if (r.status === 204) return null;
	const j = await r.json<any>().catch(() => ({}));
	const rec = j?.data?.[0];
	if (!r.ok || (rec?.status && rec.status !== "success")) throw new Error(`Zoho ${method} ${path.split("?")[0]}: ${rec?.message || j?.message || r.status}`);
	return j;
}
async function zohoUserId(db: D1Database, email: string) {
	let list = await cacheGet(db, "zoho_users");
	if (!list) {
		const j = await zoho(db, "GET", "/users?type=ActiveUsers&per_page=200");
		list = JSON.stringify((j?.users || []).map((x: any) => ({ id: x.id, email: String(x.email || "").toLowerCase() })));
		await cachePut(db, "zoho_users", list, 6 * 3600e3);
	}
	return (JSON.parse(list) as { id: string; email: string }[]).find(x => x.email === email.toLowerCase())?.id;
}

// America/New_York offset for a date, e.g. "-05:00"
function nyOffset(date: string) {
	const d = new Date(`${date}T12:00:00Z`);
	const ny = new Date(d.toLocaleString("en-US", { timeZone: "America/New_York" }));
	const mins = Math.round((ny.getTime() - new Date(d.toLocaleString("en-US", { timeZone: "UTC" })).getTime()) / 60000);
	const s = mins < 0 ? "-" : "+", a = Math.abs(mins);
	return `${s}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}
const prettyDate = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const link = (m: MeetingInfo) => appUrl() ? `${appUrl()}/#/m/${encodeURIComponent(m.id)}` : "";

function taskBody(m: MeetingInfo, d: Data, ownerId: string, status: string) {
	const desc = [`From the meeting "${m.title}" on ${m.date}${d.timestamp ? ` at ${d.timestamp}` : ""}.`,
		d.quote ? `Said: "${d.quote}"` : "", d.related_to ? `Related to: ${d.related_to}` : "",
		link(m) ? `Open in Meeting Agent: ${link(m)}` : ""].filter(Boolean).join("\n");
	return { Subject: String(d.task || "").slice(0, 250), Due_Date: /^\d{4}-\d{2}-\d{2}$/.test(d.due_date || "") ? d.due_date : null,
		Priority: ["High", "Normal", "Low"].includes(d.priority) ? d.priority : "Normal",
		Status: status === "done" ? "Completed" : "Not Started", Owner: { id: ownerId }, Description: desc, Send_Notification_Email: true };
}

function eventBody(m: MeetingInfo, d: Data, ownerId: string, participantIds: string[]) {
	const off = nyOffset(d.date);
	const [h, mi] = String(d.start_time).split(":").map(Number);
	const endMin = Math.min(23 * 60 + 59, h * 60 + mi + (Number(d.duration_minutes) > 0 ? Number(d.duration_minutes) : 30));
	const hhmm = (t: number) => `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
	return { Event_Title: String(d.title || "Follow-up meeting").slice(0, 250),
		Start_DateTime: `${d.date}T${hhmm(h * 60 + mi)}:00${off}`, End_DateTime: `${d.date}T${hhmm(endMin)}:00${off}`,
		Owner: { id: ownerId }, Participants: participantIds.map(p => ({ type: "user", participant: p })),
		Description: [d.purpose, `Agreed in "${m.title}" on ${m.date}.`, (d.attendees || []).length ? `Attendees: ${d.attendees.join(", ")}` : "",
			link(m) ? `Open in Meeting Agent: ${link(m)}` : ""].filter(Boolean).join("\n"),
		$send_notification: true };
}

// ---------- Microsoft Graph: Time Task Plan workbook ----------
async function graphToken(db: D1Database) {
	const hit = await cacheGet(db, "ms_token");
	if (hit) return hit;
	const r = await fetch(`https://login.microsoftonline.com/${env.MS_TENANT_ID}/oauth2/v2.0/token`, { method: "POST", body: new URLSearchParams({
		grant_type: "client_credentials", client_id: env.MS_CLIENT_ID, client_secret: env.MS_CLIENT_SECRET,
		scope: "https://graph.microsoft.com/.default",
	}) });
	const j = await r.json<{ access_token?: string; expires_in?: number; error_description?: string }>();
	if (!j.access_token) throw new Error(`Microsoft sign-in failed: ${(j.error_description || String(r.status)).slice(0, 160)}`);
	await cachePut(db, "ms_token", j.access_token, ((j.expires_in || 3600) - 300) * 1000);
	return j.access_token;
}
// ---------- Microsoft Graph: recap email → a draft in the accepter's Outlook ----------
// Needs the app to hold "Application Mail.ReadWrite" through Exchange RBAC, scoped to staff mailboxes only
// (no Mail permission in Entra). Nothing is ever sent: the draft waits in Drafts for the person to send.
export const mailOn = () => has(env.MS_TENANT_ID, env.MS_CLIENT_ID, env.MS_CLIENT_SECRET);
const escHtml = (t: string) => t.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
export function recapHtml(text: string) {
	const out: string[] = []; let list: string[] = [];
	const flush = () => { if (list.length) { out.push(`<ul style="margin:0 0 10px">${list.map(l => `<li>${l}</li>`).join("")}</ul>`); list = []; } };
	const link = (t: string) => escHtml(t).replace(/https?:\/\/[^\s<]+/g, u => `<a href="${u}">${u}</a>`);
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trimEnd();
		if (/^\s*[-•]\s+/.test(line)) { list.push(link(line.replace(/^\s*[-•]\s+/, ""))); continue; }
		flush();
		if (!line.trim()) continue;
		const heading = /^[A-Z][A-Za-z ]{2,30}:?$/.test(line.trim()) && !/^Thanks,?$/.test(line.trim());
		out.push(heading ? `<p style="margin:12px 0 4px"><b>${escHtml(line.trim())}</b></p>` : `<p style="margin:0 0 10px">${link(line)}</p>`);
	}
	flush();
	return `<div style="font-family:Aptos,Calibri,Arial,sans-serif;font-size:12pt">${out.join("")}</div>`;
}
// Creates the draft (or updates the one made earlier) in `mailbox`. Returns its id and Outlook web link.
export async function outlookDraft(db: D1Database, mailbox: string, d: { subject: string; body: string; to: string[]; draft_id?: string }) {
	const msg = { subject: d.subject, body: { contentType: "HTML", content: recapHtml(d.body) },
		toRecipients: d.to.map(address => ({ emailAddress: { address } })) };
	const base = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailbox)}/messages`;
	const call = async (method: string, url: string) => {
		const r = await fetch(url, { method, headers: { authorization: `Bearer ${await graphToken(db)}`, "content-type": "application/json" }, body: JSON.stringify(msg) });
		const j = await r.json<{ id?: string; webLink?: string; isDraft?: boolean; error?: { code?: string; message?: string } }>().catch(() => ({} as never));
		return { ok: r.ok, status: r.status, j };
	};
	let r = d.draft_id ? await call("PATCH", `${base}/${encodeURIComponent(d.draft_id)}`) : null;
	if (!r || !r.ok || r.j.isDraft === false) r = await call("POST", base);   // the old draft was sent or deleted: make a new one
	if (!r.ok || !r.j.id) {
		const why = r.j.error?.code === "ErrorAccessDenied" || r.status === 403
			? `the app isn't allowed to write drafts in ${mailbox} yet (Microsoft 365 admin step)` : `${r.j.error?.code || r.status}: ${(r.j.error?.message || "").slice(0, 160)}`;
		throw new Error(`Couldn't make the Outlook draft: ${why}`);
	}
	return { draft_id: r.j.id, outlook_url: r.j.webLink || "" };
}

// Every sheet change for one item runs inside one Excel session, so a read right after a write sees that write.
type Sid = string | undefined;
async function graph(db: D1Database, method: string, path: string, body?: unknown, sid?: Sid) {
	const base = `https://graph.microsoft.com/v1.0/drives/${env.MS_TTP_DRIVE_ID}/items/${env.MS_TTP_ITEM_ID}/workbook`;
	for (let attempt = 0; attempt < 3; attempt++) {
		const headers: Record<string, string> = { authorization: `Bearer ${await graphToken(db)}`, "content-type": "application/json" };
		if (sid) headers["workbook-session-id"] = sid;
		const r = await fetch(base + path, { method, headers,
			body: body ? JSON.stringify(body) : undefined });
		if (r.status === 429 || r.status === 503 || r.status === 504) { await new Promise(res => setTimeout(res, 1500 * (attempt + 1))); continue; }
		if (r.status === 204) return null;
		const j = await r.json<any>().catch(() => ({}));
		if (r.status === 404) return { notFound: true };
		if (!r.ok) throw new Error(`Sheet ${method}: ${j?.error?.message || r.status}`.slice(0, 200));
		return j;
	}
	throw new Error("Sheet: Microsoft is busy, will retry");
}
async function openSession(db: D1Database): Promise<Sid> {
	const j = await graph(db, "POST", "/createSession", { persistChanges: true }).catch(() => null);
	return j?.id;
}
const closeSession = (db: D1Database, sid: Sid) => sid ? graph(db, "POST", "/closeSession", {}, sid).catch(() => null) : null;
const ws = (tab: string) => `/worksheets/${encodeURIComponent(tab)}`;
const tableName = (tab: string) => `MeetingTasks_${tab.replace(/[^A-Za-z0-9]+/g, "_")}`;
const HEADERS = ["Task", "Due date", "Status", "Priority", "Meeting", "Link", "Ref"];
const colEnd = String.fromCharCode(64 + HEADERS.length); // "G"

// The app owns one table per tab, two rows below whatever people typed. It never edits anything else.
async function ensureTable(db: D1Database, tab: string, sid?: Sid) {
	const name = tableName(tab);
	if (await cacheGet(db, `table:${env.MS_TTP_ITEM_ID}:${name}`)) return name;
	const t = await graph(db, "GET", `/tables/${name}?$select=name`, undefined, sid);
	if (!t?.notFound) { await cachePut(db, `table:${env.MS_TTP_ITEM_ID}:${name}`, "1", 86400e3); return name; }
	const used = await graph(db, "GET", `${ws(tab)}/usedRange(valuesOnly=true)?$select=address`, undefined, sid);
	if (used?.notFound) throw new Error(`Sheet tab "${tab}" not found`);
	const last = Number(String(used?.address || "A1").match(/(\d+)$/)?.[1] || 1);
	const titleRow = last + 3, headRow = titleRow + 1;
	// Make the table first: if Excel refuses (e.g. merged cells in the way), nothing has been written to the tab yet,
	// so retries don't pile up title rows.
	const made = await graph(db, "POST", `${ws(tab)}/tables/add`, { address: `A${headRow}:${colEnd}${headRow + 1}`, hasHeaders: true }, sid);
	await graph(db, "PATCH", `/tables/${made.id}`, { name }, sid);
	await graph(db, "PATCH", `${ws(tab)}/range(address='A${titleRow}')`, { values: [["From meetings — kept up to date by the Meeting Agent. Edit or accept tasks in the app, not here."]] }, sid);
	await graph(db, "PATCH", `${ws(tab)}/range(address='A${titleRow}')/format/font`, { bold: true }, sid);
	// Excel sometimes widens a new table to match the data above it; drop any columns past ours.
	const cols = ((await graph(db, "GET", `/tables/${name}/columns?$select=id,index`, undefined, sid))?.value || []) as { id: string; index: number }[];
	for (const c of cols.filter(c => c.index >= HEADERS.length).sort((a, b) => b.index - a.index))
		await graph(db, "DELETE", `/tables/${name}/columns/${c.id}`, undefined, sid);
	await graph(db, "PATCH", `/tables/${name}/headerRowRange`, { values: [HEADERS] }, sid);   // make sure the column names stick
	await cachePut(db, `table:${env.MS_TTP_ITEM_ID}:${name}`, "1", 86400e3);
	return name;
}
async function tableRows(db: D1Database, name: string, sid?: Sid) {
	const j = await graph(db, "GET", `/tables/${name}/rows?$select=index,values`, undefined, sid);
	return ((j?.value || []) as { index: number; values: unknown[][] }[]).map(r => ({ index: r.index, values: r.values[0] }));
}
async function upsertRow(db: D1Database, tab: string, ref: string, values: string[], sid?: Sid) {
	const name = await ensureTable(db, tab, sid);
	let rows = await tableRows(db, name, sid);
	const width = rows[0]?.values.length || HEADERS.length;   // fit the row to the table, whatever its width
	values = [...values, ...Array(Math.max(0, width - values.length)).fill("")].slice(0, width);
	const mine = rows.filter(r => r.values[HEADERS.length - 1] === ref);
	const blank = rows.find(r => r.values.every(v => v === "" || v === null));   // a new table starts with one; removed tasks may leave some
	const spot = mine[0] || blank;
	if (spot) await graph(db, "PATCH", `/tables/${name}/rows/itemAt(index=${spot.index})`, { values: [values] }, sid);
	else await addRow(db, tab, name, values, sid);
	rows = await tableRows(db, name, sid);
	const drop = rows.filter(r => r.values[HEADERS.length - 1] === ref).slice(1);   // leftovers from an interrupted sync
	for (const r of drop.sort((x, y) => y.index - x.index)) await deleteRow(db, name, r.index, sid);
}
const mergedBlock = (e: unknown) => /merged cells/i.test(String(e));
// Adding a table row makes Excel insert cells, which it refuses when merged cells would move. Then write the row
// just below the table instead and re-wrap the table around it (nothing is inserted or shifted that way).
async function addRow(db: D1Database, tab: string, name: string, values: string[], sid?: Sid) {
	try { await graph(db, "POST", `/tables/${name}/rows`, { values: [values] }, sid); return; }
	catch (e) { if (!mergedBlock(e)) throw e; }
	const addr = String((await graph(db, "GET", `/tables/${name}/range?$select=address`, undefined, sid))?.address || "");
	const m = addr.match(/!\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)$/);
	if (!m) throw new Error(`Sheet: can't read the table range (${addr})`);
	const below = `${m[1]}${Number(m[4]) + 1}:${m[3]}${Number(m[4]) + 1}`;
	const under = await graph(db, "GET", `${ws(tab)}/range(address='${below}')?$select=values`, undefined, sid);
	if ((under?.values?.[0] || []).some((v: unknown) => v !== "" && v !== null))
		throw new Error(`Sheet tab "${tab}": row ${below} under the task table isn't empty, so the table can't grow`);
	await graph(db, "PATCH", `${ws(tab)}/range(address='${below}')`, { values: [values] }, sid);
	await graph(db, "POST", `/tables/${name}/convertToRange`, {}, sid);
	const made = await graph(db, "POST", `${ws(tab)}/tables/add`, { address: `${m[1]}${m[2]}:${m[3]}${Number(m[4]) + 1}`, hasHeaders: true }, sid);
	await graph(db, "PATCH", `/tables/${made.id}`, { name }, sid);
}
// Deleting shifts cells up, which merged cells can block too; then just blank the row (the next task reuses it).
async function deleteRow(db: D1Database, name: string, index: number, sid?: Sid) {
	try { await graph(db, "DELETE", `/tables/${name}/rows/itemAt(index=${index})`, undefined, sid); }
	catch (e) {
		if (!mergedBlock(e)) throw e;
		await graph(db, "PATCH", `/tables/${name}/rows/itemAt(index=${index})`, { values: [HEADERS.map(() => "")] }, sid);
	}
}
async function removeRow(db: D1Database, tab: string, ref: string, sid?: Sid) {
	const name = tableName(tab);
	const rows = await tableRows(db, name, sid).catch(() => []);
	const mine = rows.filter(r => r.values[HEADERS.length - 1] === ref).sort((a, b) => b.index - a.index);
	let left = rows.length;
	for (const hit of mine) {   // a table must keep one row: blank it instead of deleting the last one
		if (left === 1) await graph(db, "PATCH", `/tables/${name}/rows/itemAt(index=${hit.index})`, { values: [HEADERS.map(() => "")] }, sid);
		else { await deleteRow(db, name, hit.index, sid); left--; }
	}
}

// ---------- the sync itself ----------
const staffByName = (o: Org, name: string) => o.staff.find(s => s.name === name);
const attendeeStaff = (o: Org, d: Data) => (d.attendees || []).map((a: string) =>
	o.staff.find(s => s.name === a || s.name.split(" ")[0] === a.split(" ")[0] || (s.aliases || []).includes(a))).filter(Boolean) as Staff[];

const SYNC_FIELDS = ["zoho_id", "zoho_kind", "zoho_owner_id", "sheet_tab", "sheet_purged_at", "sync_error", "synced_at", "synced_rev"];

/** Bring one action in line with Zoho and the sheet. Runs one at a time per action (a short lock in its own row),
 *  always re-reads the latest version, writes back only its own fields, and goes again if the item changed meanwhile. */
/** Before deleting a meeting: wait for any running sync on its items, then remove them from Zoho and the sheet. */
export async function unsyncMeeting(db: D1Database, o: Org, m: MeetingInfo) {
	const list = (await db.prepare("SELECT key FROM actions WHERE meeting_id = ? AND type IN ('task','meeting')").bind(m.id).all<{ key: string }>()).results;
	for (const { key } of list) {
		for (let i = 0; i < 20; i++) {
			const r = await db.prepare("SELECT COALESCE(json_extract(data,'$.sync_lock'),0) AS lock FROM actions WHERE meeting_id = ? AND key = ?").bind(m.id, key).first<{ lock: number }>();
			if (!r || !r.lock || r.lock < Date.now() - 60_000) break;
			await new Promise(res => setTimeout(res, 2000));
		}
		const a = await db.prepare("SELECT meeting_id, key, type, status, data FROM actions WHERE meeting_id = ? AND key = ?").bind(m.id, key).first<ActionRow>();
		if (!a) continue;
		const d = JSON.parse(a.data);
		if (d.zoho_id || d.sheet_tab || ["approved", "done"].includes(a.status)) await syncOnce(db, o, m, a, { gone: true });
	}
}

export async function syncAction(db: D1Database, o: Org, m: MeetingInfo, a: ActionRow, opts: { gone?: boolean; approverEmail?: string } = {}) {
	if (opts.gone) return syncOnce(db, o, m, a, opts);   // meeting being deleted: work from the snapshot, write nothing
	for (let round = 0; round < 3; round++) {
		const now = Date.now();
		const lock = await db.prepare(`UPDATE actions SET data = json_set(data, '$.sync_lock', ?) WHERE meeting_id = ? AND key = ?
			AND COALESCE(json_extract(data, '$.sync_lock'), 0) < ?`).bind(now, a.meeting_id, a.key, now - 60_000).run();
		if (!lock.meta.changes) return null;   // another sync is on it; it re-checks for changes before it stops
		const row = await db.prepare("SELECT meeting_id, key, type, status, data FROM actions WHERE meeting_id = ? AND key = ?")
			.bind(a.meeting_id, a.key).first<ActionRow>();
		if (!row) return null;
		const rev = Number(JSON.parse(row.data).rev || 0);
		const d = await syncOnce(db, o, m, row, opts);
		d.synced_rev = rev;
		await db.prepare(`UPDATE actions SET data = json_set(data, ${SYNC_FIELDS.map(f => `'$.${f}', ?`).join(", ")}, '$.sync_lock', 0)
			WHERE meeting_id = ? AND key = ?`).bind(...SYNC_FIELDS.map(f => d[f] ?? ""), a.meeting_id, a.key).run();
		const after = await db.prepare("SELECT json_extract(data, '$.rev') AS rev FROM actions WHERE meeting_id = ? AND key = ?")
			.bind(a.meeting_id, a.key).first<{ rev: number | null }>();
		if (Number(after?.rev || 0) === rev) return d;
	}
	return null;
}

async function syncOnce(db: D1Database, o: Org, m: MeetingInfo, a: ActionRow, opts: { gone?: boolean; approverEmail?: string }) {
	const d: Data = JSON.parse(a.data);
	const errors: string[] = [];
	const live = !opts.gone && ["approved", "done"].includes(a.status);
	const ref = `${a.meeting_id}:${a.key}`;

	if (a.type === "task") {
		const owner = staffByName(o, d.owner);
		const want = live && owner?.email;
		if (zohoOn()) {
			try {
				if (want) {
					const ownerId = await zohoUserId(db, owner!.email!);
					if (!ownerId) throw new Error(`${owner!.name} has no active Zoho CRM user`);
					const body = taskBody(m, d, ownerId, a.status);
					if (d.zoho_id) {
						try { await zoho(db, "PUT", `/Tasks/${d.zoho_id}`, { data: [body] }); }
						catch (e) { if (/INVALID_DATA|not found|record not found|ENTITY_ID_INVALID/i.test(String(e))) d.zoho_id = ""; else throw e; }
					}
					if (!d.zoho_id) d.zoho_id = (await zoho(db, "POST", "/Tasks", { data: [body] }))?.data?.[0]?.details?.id;
					d.zoho_kind = "Tasks";
				} else if (d.zoho_id) {
					await zoho(db, "DELETE", `/Tasks/${d.zoho_id}`).catch(e => { if (!/not found|INVALID_DATA/i.test(String(e))) throw e; });
					d.zoho_id = ""; d.zoho_kind = "";
				}
			} catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
		}
		if (sheetOn()) {
			const sid = await openSession(db);
			try {
				// A done row the daily tidy deleted stays out of the sheet; reopening the task brings it back.
				const purged = !!d.sheet_purged_at && a.status === "done";
				const tab = want && !purged ? owner?.sheet_tab || "" : "";
				if (d.sheet_tab && d.sheet_tab !== tab) { await removeRow(db, d.sheet_tab, ref, sid); d.sheet_tab = ""; }
				if (opts.gone && owner?.sheet_tab && owner.sheet_tab !== d.sheet_tab) await removeRow(db, owner.sheet_tab, ref, sid);
				if (tab) {
					await upsertRow(db, tab, ref, [String(d.task || ""), d.due_date ? `'${prettyDate(d.due_date)}` : "", a.status === "done" ? "Done" : "To do",
						d.priority || "Normal", `${m.title} (${m.date})`, link(m) ? `=HYPERLINK("${link(m)}","Open")` : "", ref], sid);
					d.sheet_tab = tab; d.sheet_purged_at = "";
				}
			} catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
			finally { await closeSession(db, sid); }
		}
	}

	if (a.type === "meeting" && zohoOn()) {
		try {
			const want = live && /^\d{4}-\d{2}-\d{2}$/.test(d.date || "") && /^\d{2}:\d{2}$/.test(d.start_time || "");
			if (want) {
				const people = attendeeStaff(o, d);
				const ids = (await Promise.all(people.map(p => zohoUserId(db, p.email!)))).filter(Boolean) as string[];
				const approver = opts.approverEmail ? await zohoUserId(db, opts.approverEmail) : undefined;
				const ownerId = d.zoho_owner_id || approver || ids[0];
				if (!ownerId) throw new Error("No staff member to own the calendar event");
				const body = eventBody(m, d, ownerId, ids);
				if (d.zoho_id) await zoho(db, "PUT", `/Events/${d.zoho_id}`, { data: [body] });
				else d.zoho_id = (await zoho(db, "POST", "/Events", { data: [body] }))?.data?.[0]?.details?.id;
				d.zoho_kind = "Events"; d.zoho_owner_id = ownerId;
			} else if (d.zoho_id) {
				await zoho(db, "DELETE", `/Events/${d.zoho_id}`).catch(e => { if (!/not found|INVALID_DATA/i.test(String(e))) throw e; });
				d.zoho_id = ""; d.zoho_kind = ""; d.zoho_owner_id = "";
			}
		} catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
	}

	d.sync_error = errors.join(" · ").slice(0, 400);
	d.synced_at = new Date().toISOString();
	return d;
}

/** Every 15 minutes: retry anything that failed or never synced, and pull "Completed" back from Zoho. */
export async function sweep(db: D1Database, o: Org) {
	const out = { retried: 0, completed: 0, errors: 0 };
	if (!zohoOn() && !sheetOn()) return out;
	const todo = (await db.prepare(`SELECT a.meeting_id, a.key, a.type, a.status, a.data, m.id, m.title, m.date, m.participants
		FROM actions a JOIN meetings m ON m.id = a.meeting_id
		WHERE a.type IN ('task','meeting') AND (
		  (a.status IN ('approved','done') AND (COALESCE(json_extract(a.data,'$.synced_rev'),-1) <> COALESCE(json_extract(a.data,'$.rev'),0)
		     OR COALESCE(json_extract(a.data,'$.sync_error'),'') <> ''))
		  OR (a.status IN ('pending','skipped') AND (COALESCE(json_extract(a.data,'$.zoho_id'),'') <> '' OR COALESCE(json_extract(a.data,'$.sheet_tab'),'') <> '')))
		LIMIT 25`).all<ActionRow & MeetingInfo>()).results;
	for (const r of todo) { const d = await syncAction(db, o, r, r); out.retried++; if (d?.sync_error) out.errors++; }

	if (zohoOn()) {
		const open = (await db.prepare(`SELECT a.meeting_id, a.key, a.type, a.status, a.data, m.id, m.title, m.date, m.participants
			FROM actions a JOIN meetings m ON m.id = a.meeting_id
			WHERE a.type = 'task' AND a.status = 'approved' AND COALESCE(json_extract(a.data,'$.zoho_id'),'') <> '' LIMIT 100`)
			.all<ActionRow & MeetingInfo>()).results;
		if (open.length) {
			const ids = open.map(r => JSON.parse(r.data).zoho_id).join(",");
			const j = await zoho(db, "GET", `/Tasks?ids=${ids}&fields=Status`).catch(() => null);
			const done = new Set(((j?.data || []) as { id: string; Status: string }[]).filter(t => t.Status === "Completed").map(t => t.id));
			for (const r of open.filter(r => done.has(JSON.parse(r.data).zoho_id))) {
				await db.prepare(`UPDATE actions SET status = 'done', data = json_set(data, '$.done_at', ?, '$.done_in', 'zoho',
					'$.rev', COALESCE(json_extract(data, '$.rev'), 0) + 1) WHERE meeting_id = ? AND key = ? AND status = 'approved'`)
					.bind(new Date().toISOString(), r.meeting_id, r.key).run();
				await syncAction(db, o, r, r);
				out.completed++;
			}
		}
	}
	return out;
}

// ---------- daily tidy: hide finished rows, delete them 30 days later ----------
// Only for tabs listed in TTP_CLEANUP_TABS (comma-separated). Two kinds of row:
//   rows people typed (above the app's table): status column (header "Update" or "Status") = "Done". The day a row is
//     first seen Done is kept in D1 (sheet_done); it is hidden at once and the whole row deleted after 30 days.
//     Set it back to anything else and it is shown again.
//   rows in the app's own task table: Status "Done" → hidden; 30 days after the task was done the row is deleted and the
//     task marked sheet_purged_at so the sync never writes it back (reopening the task in the app brings it back).
const KEEP_DAYS = 30, DAY = 86400e3;
export const cleanupTabs = () => (env.TTP_CLEANUP_TABS || "").split(",").map(t => t.trim()).filter(Boolean);
const norm = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const isDone = (v: unknown) => norm(v) === "done";
const runs = (rows: number[]) => {   // [5,6,7,10] → [[5,7],[10,10]]
	const out: [number, number][] = [];
	for (const r of [...new Set(rows)].sort((a, b) => a - b)) {
		const last = out[out.length - 1];
		if (last && r === last[1] + 1) last[1] = r; else out.push([r, r]);
	}
	return out;
};
async function setHidden(db: D1Database, tab: string, rows: number[], hidden: boolean, sid: Sid) {
	for (const [a, b] of runs(rows)) await graph(db, "PATCH", `${ws(tab)}/range(address='A${a}:A${b}')`, { rowHidden: hidden }, sid);
}
type TidyOpts = { dryRun?: boolean; testText?: string; testDays?: number };
type Planned = { row: number; task: string; age_days: number };

async function tidyTab(db: D1Database, tab: string, o: TidyOpts) {
	const now = Date.now(), out = { tab, hide: [] as Planned[], delete: [] as Planned[], show: [] as Planned[], notes: [] as string[] };
	const sid = o.dryRun ? undefined : await openSession(db);
	try {
		// Where the app's table starts; everything above its title row is people's own rows.
		const name = tableName(tab);
		const t = await graph(db, "GET", `/tables/${name}/range?$select=address`, undefined, sid);
		const tm = String(t?.address || "").match(/!\$?[A-Z]+\$?(\d+):/);
		const headRow = tm ? Number(tm[1]) : Infinity;
		const used = await graph(db, "GET", `${ws(tab)}/usedRange(valuesOnly=true)?$select=address,values`, undefined, sid);
		if (!used || used.notFound) throw new Error(`Sheet tab "${tab}" not found`);
		const um = String(used.address || "").match(/!\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)$/);
		if (!um) throw new Error(`Sheet tab "${tab}": can't read the used range (${used.address})`);
		const firstRow = Number(um[2]), lastCol = um[3];
		const values = (used.values || []) as unknown[][];

		// 1. rows people typed
		let statusCol = -1, start = values.length;
		for (let i = 0; i < values.length && firstRow + i < headRow - 1; i++) {
			const j = values[i].findIndex(v => ["update", "status"].includes(norm(v)));
			if (j >= 0) { statusCol = j; start = i + 1; break; }
		}
		if (statusCol < 0) out.notes.push("No 'Update' or 'Status' header above the task table; typed rows left alone.");
		const seen = new Map(((await db.prepare("SELECT key, first_done FROM sheet_done WHERE tab = ?").bind(tab)
			.all<{ key: string; first_done: number }>()).results).map(r => [r.key, r.first_done]));
		const doneKeys = new Set<string>();
		const typedDelete: { row: number; key: string }[] = [];
		for (let i = start; statusCol >= 0 && i < values.length && firstRow + i < headRow - 1; i++) {
			const row = firstRow + i, key = norm(values[i][0]), task = String(values[i][0] ?? "").trim();
			if (!key) continue;
			if (!isDone(values[i][statusCol])) {
				if (seen.has(key)) out.show.push({ row, task, age_days: 0 });   // set back from Done: show it again
				continue;
			}
			doneKeys.add(key);
			let first = seen.get(key);
			if (first === undefined) {
				first = now;
				if (!o.dryRun) await db.prepare("INSERT OR IGNORE INTO sheet_done (tab, key, first_done) VALUES (?, ?, ?)").bind(tab, key, now).run();
			}
			let age = (now - first) / DAY;
			if (o.testText && key === norm(o.testText)) age = o.testDays ?? KEEP_DAYS;
			const p = { row, task, age_days: Math.floor(age) };
			if (age >= KEEP_DAYS) { out.delete.push(p); typedDelete.push({ row, key }); } else out.hide.push(p);
		}

		// 2. rows in the app's own table
		const tableDelete: { index: number; ref: string; row: number }[] = [];
		if (headRow !== Infinity) {
			for (const r of await tableRows(db, name, sid)) {
				if (!isDone(r.values[2])) continue;
				const ref = String(r.values[HEADERS.length - 1] || ""), row = headRow + 1 + r.index, task = String(r.values[0] || "");
				const cut = ref.lastIndexOf(":");
				const a = cut > 0 ? await db.prepare("SELECT data FROM actions WHERE meeting_id = ? AND key = ?")
					.bind(ref.slice(0, cut), ref.slice(cut + 1)).first<{ data: string }>() : null;
				const doneAt = Date.parse(a ? JSON.parse(a.data).done_at || "" : "");
				const age = Number.isFinite(doneAt) ? (now - doneAt) / DAY : 0;   // no done date yet: just hide it
				const p = { row, task, age_days: Math.floor(age) };
				if (a && age >= KEEP_DAYS) { out.delete.push(p); tableDelete.push({ index: r.index, ref, row }); } else out.hide.push(p);
			}
		}
		if (o.dryRun) return out;

		// Hide first (row numbers are still the ones just read), then delete bottom-up: the app's table first (it sits
		// below the typed rows, so deleting there moves nothing above it), then the typed rows.
		await setHidden(db, tab, out.hide.map(p => p.row), true, sid);
		await setHidden(db, tab, out.show.map(p => p.row), false, sid);
		for (const p of out.show) await db.prepare("DELETE FROM sheet_done WHERE tab = ? AND key = ?").bind(tab, norm(p.task)).run();
		for (const k of seen.keys()) if (!doneKeys.has(k) && !out.show.some(p => norm(p.task) === k))
			await db.prepare("DELETE FROM sheet_done WHERE tab = ? AND key = ?").bind(tab, k).run();   // row gone or renamed

		for (const d of tableDelete.sort((x, y) => y.index - x.index)) {
			const cut = d.ref.lastIndexOf(":");
			// Claim the task (skip it if a sync holds it right now), so the sync won't write the row back.
			const claim = await db.prepare(`UPDATE actions SET data = json_set(data, '$.sheet_purged_at', ?, '$.sheet_tab', '')
				WHERE meeting_id = ? AND key = ? AND status = 'done' AND COALESCE(json_extract(data, '$.sync_lock'), 0) < ?`)
				.bind(new Date(now).toISOString(), d.ref.slice(0, cut), d.ref.slice(cut + 1), now - 60_000).run();
			if (!claim.meta.changes) { out.notes.push(`Kept ${d.ref} for now (being synced or reopened).`); continue; }
			await removeRow(db, tab, d.ref, sid);
		}
		for (const d of typedDelete.sort((x, y) => y.row - x.row)) {
			// Re-read the row just before deleting it: only delete if it is still the same Done row.
			const cur = await graph(db, "GET", `${ws(tab)}/range(address='${um[1]}${d.row}:${lastCol}${d.row}')?$select=values`, undefined, sid);
			const v = (cur?.values?.[0] || []) as unknown[];
			if (norm(v[0]) !== d.key || !isDone(v[statusCol])) { out.notes.push(`Row ${d.row} changed since it was read; left alone.`); continue; }
			try {
				await graph(db, "POST", `${ws(tab)}/range(address='${d.row}:${d.row}')/delete`, { shift: "Up" }, sid);
				await db.prepare("DELETE FROM sheet_done WHERE tab = ? AND key = ?").bind(tab, d.key).run();
			} catch (e) {
				out.notes.push(`Couldn't delete row ${d.row} (${String(e instanceof Error ? e.message : e).slice(0, 120)}); left hidden.`);
				await setHidden(db, tab, [d.row], true, sid);
			}
		}
		return out;
	} finally { await closeSession(db, sid); }
}

/** Hide Done rows and delete the ones older than 30 days, in every tab listed in TTP_CLEANUP_TABS.
 *  dryRun lists what would happen and changes nothing. testText/testDays treat one typed row as that many days old. */
export async function tidySheets(db: D1Database, o: TidyOpts = {}) {
	if (!sheetOn()) return { tabs: [], note: "Sheet sync is off" };
	await cachePut(db, `tidy:${new Date().toISOString().slice(0, 10)}`, "1", 2 * DAY);   // a run by hand counts as today's
	const tabs = cleanupTabs();
	if (!tabs.length) return { tabs: [], note: "TTP_CLEANUP_TABS is empty" };
	const results = [];
	for (const tab of tabs) {
		try { results.push(await tidyTab(db, tab, o)); }
		catch (e) { results.push({ tab, error: e instanceof Error ? e.message : String(e) }); }
	}
	return { dry_run: !!o.dryRun, keep_days: KEEP_DAYS, tabs: results };
}
/** Once a day, on the first sweep after 11:00 UTC (6-7 AM Eastern). */
export async function tidyDaily(db: D1Database) {
	if (!sheetOn() || !cleanupTabs().length || new Date().getUTCHours() < 11) return null;
	const k = `tidy:${new Date().toISOString().slice(0, 10)}`;
	if (await cacheGet(db, k)) return null;
	await cachePut(db, k, "1", 2 * DAY);   // claim the day first so a failure doesn't retry every 15 minutes
	const r = await tidySheets(db);
	console.log("tidy", JSON.stringify(r).slice(0, 2000));
	return r;
}
