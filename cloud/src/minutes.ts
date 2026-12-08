import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";

export const MODEL = "claude-opus-5-5";

const ActionItem = z.object({
	id: z.string().describe("A1, A2, ..."),
	task: z.string().describe("Imperative, specific, self-contained task title"),
	owner: z.string().describe("Full staff name, a guest as 'Name (Company)', or 'Unassigned'"),
	owner_basis: z.enum(["named", "inferred", "none"]).describe("named = the owner's name was said; inferred = worked out from who was asked and who answered; none = Unassigned"),
	due_date: z.string().describe("YYYY-MM-DD resolved from the meeting date, or ''"),
	due_text: z.string().describe("How the deadline was said, or ''"),
	priority: z.enum(["High", "Normal", "Low"]),
	related_to: z.string().describe("Named student, lead, employer or batch, or ''"),
	timestamp: z.string().describe("HH:MM:SS where it was agreed"),
	quote: z.string().describe("Short verbatim quote that supports it"),
});

export const Minutes = z.object({
	summary: z.string().describe("3-6 sentence plain-language summary"),
	topics: z.array(z.object({ title: z.string(), notes: z.array(z.string()) })),
	decisions: z.array(z.object({ decision: z.string(), made_by: z.string() })),
	action_items: z.array(ActionItem),
	follow_up_meetings: z.array(z.object({
		title: z.string(), date: z.string(), start_time: z.string(),
		duration_minutes: z.number(), attendees: z.array(z.string()), purpose: z.string(),
	})),
	open_questions: z.array(z.string()),
	recap_email_subject: z.string(),
	recap_email_body: z.string().describe("Plain-text recap: summary, decisions, each person's tasks with dates, open questions. Ends with 'Thanks,'"),
});
export type MinutesT = z.infer<typeof Minutes>;

export type Org = {
	org_name: string;
	org_description: string;
	// email = the Zoho account they sign in with; access "all" = sees every meeting, including private ones
	staff: { name: string; role: string; aliases?: string[]; email?: string; access?: "all"; sheet_tab?: string }[];
	vocabulary: string[];
};

// Name hints pushed from the CRM (PUT /api/hints). Kept in D1, never in the repo.
export type Hints = {
	people: { name: string; note?: string }[]; // current leads and students, note = "lead" / batch code
	employers: string[];
};

const SYSTEM = (org: Org) => `You are the meeting secretary for ${org.org_name}, ${org.org_description}.

Turn a meeting transcript into accurate minutes that staff can act on.

Rules:
- Only record what was actually said. Never invent tasks, owners, dates or decisions.
- An action item is a concrete commitment or request someone accepted. Ideas, status updates and complaints are not actions.
- The transcript has NO speaker labels (one microphone in the room). Take a task owner from a name actually
  spoken (e.g. "Sam, can you..." followed by agreement): owner_basis "named".
- If an attendee list is given and has 4 people or fewer, you may also work out the owner of a first-person
  commitment ("I'll send it Friday") from the flow of the conversation: who was asked, who answered, which side
  each person is on (staff vs. a guest's company). Set owner_basis "inferred". Only do this when the flow makes it
  clear; otherwise use 'Unassigned' with owner_basis "none". Never infer with 5+ attendees or no attendee list.
- Guests (outside people) can own commitments too; write them as 'Name (Company)'. A guest's commitment is still
  an action item, so staff can track it.
- If attendees are given, name them in the recap email's first line.
- Resolve relative dates against the meeting date. 'This week' with no day = the Friday of the meeting week.
- A follow-up meeting only counts if a day or time was agreed. List it under follow_up_meetings only, not also as an action item.
- Open questions = things someone explicitly raised and left undecided. Do not add your own concerns.
- Transcription can misspell names and terms; correct them using the staff list and vocabulary.
- If a "Known people" or "Known employers" list is given, use it to spell students, leads and employers exactly
  as the CRM has them, and prefer someone in a current batch when a first name matches several people.
  Several first names said in a row ("Eli Jarrell Eric") are usually separate people: never join them into one
  full name unless that exact full name is on the list. Expand a first name to a full name only when the list
  has exactly one fitting match (right program and timing); otherwise keep the first name as heard.
- Keep it short and plain. Staff read this on a phone.`;

const ts = (s: number) => new Date(Math.max(0, s) * 1000).toISOString().substring(11, 19);

// The exact instructions and input the minutes writer gets. Shared by the API path below and the Claude Code path
// (MCP get_minutes_brief / save_minutes), so both produce the same minutes.
export function minutesBrief(org: Org, title: string, date: string,
	pieces: { start_s: number; text: string }[], hints?: Hints | null,
	attendees: { name: string; role?: string; org?: string; guest: boolean }[] = [], alreadyAccepted: string[] = []) {
	const day = new Date(`${date}T12:00:00Z`);
	const weekday = day.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
	const transcript = pieces.map(p => `[${ts(p.start_s)}] ${p.text}`).join("\n");
	const context = `Meeting: ${title}
Meeting date: ${date} (${weekday})
Staff list: ${org.staff.map(s => `${s.name} (${s.role}; also called ${(s.aliases || []).join(", ") || "-"})`).join("; ")}
Vocabulary: ${org.vocabulary.join(", ")}` +
		(alreadyAccepted.length ? `\nAlready accepted earlier (do not list these again as action items): ${alreadyAccepted.join("; ")}` : "") +
		(attendees.length ? `\nAttendees (${attendees.length}): ${attendees.map(a => a.guest ? `${a.name} (guest${a.org ? `, ${a.org}` : ""})` : `${a.name} (staff, ${a.role || ""})`).join("; ")}` : "\nAttendees: not given") +
		(hints?.people?.length ? `\nKnown people (CRM spelling; note = lead or batch): ${hints.people.map(p => p.note ? `${p.name} [${p.note}]` : p.name).join("; ")}` : "") +
		(hints?.employers?.length ? `\nKnown employers: ${hints.employers.join("; ")}` : "");
	return { system: SYSTEM(org), user: `${context}\n<transcript>\n${transcript}\n</transcript>` };
}
export const minutesSchema = () => z.toJSONSchema(Minutes);

export async function writeMinutes(apiKey: string, ...args: Parameters<typeof minutesBrief>) {
	const brief = minutesBrief(...args);
	const client = new Anthropic({ apiKey });
	const res = await client.messages.parse(
		{
			model: MODEL,
			max_tokens: 16000,
			system: brief.system,
			output_config: { effort: "medium", format: zodOutputFormat(Minutes) },
			messages: [{ role: "user", content: brief.user }],
			// On a safety decline, re-run on Anthropic's recommended fallback model instead of failing.
			fallbacks: "default",
		} as Parameters<typeof client.messages.parse>[0],
		{ headers: { "anthropic-beta": "server-side-fallback-2026-07-01" } },
	);
	if (res.stop_reason === "refusal") throw new Error("Claude declined this transcript");
	if (res.stop_reason === "max_tokens" || !res.parsed_output) throw new Error(`Incomplete minutes (${res.stop_reason}); try again`);
	const cost = res.usage.input_tokens * 4 / 1e6 + res.usage.output_tokens * 20 / 1e6;
	return { minutes: res.parsed_output as MinutesT, cost, model: res.model };
}

// ---------- Open model (no Claude tokens) ----------
// gpt-oss-120b (open weights) on Cloudflare Workers AI through the Worker's AI binding: no extra key, about
// $0.35 per M input / $0.75 per M output tokens (a 1-hour meeting is roughly 1-2 cents). Groq hosts the same model
// and is tried if Workers AI fails, when GROQ_API_KEY is set. Groq's free tier caps a request at 8,000 tokens a
// minute, so it only rescues short meetings; longer ones are retried hourly by the sweep (see retryFailedMinutes).
export const OPEN_MODEL = "@cf/openai/gpt-oss-120b";
const GROQ_OPEN_MODEL = "openai/gpt-oss-120b";
type Msg = { role: "system" | "user" | "assistant"; content: string };

function replyText(out: any): string {
	if (typeof out === "string") return out;
	const c = out?.choices?.[0]?.message?.content ?? out?.response ?? out?.output_text;
	if (typeof c === "string") return c;
	if (c && typeof c === "object") return JSON.stringify(c);
	// Responses-API shape: output[].content[].text
	const parts = (out?.output || []).flatMap((o: any) => o?.content || []).map((p: any) => p?.text).filter(Boolean);
	return parts.join("") || "";
}
function firstJson(text: string): unknown {
	const t = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
	try { return JSON.parse(t); } catch { /* fall through */ }
	const a = t.indexOf("{"), b = t.lastIndexOf("}");
	if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch { /* fall through */ } }
	return null;
}
// $ per million tokens [input, output] for cost display; unknown models show 0.
const PRICES: Record<string, [number, number]> = { "@cf/openai/gpt-oss-120b": [0.35, 0.75] };
async function runOpen(ai: Ai, groqKey: string | undefined, messages: Msg[], model = OPEN_MODEL) {
	let cfErr = "";
	try {
		const opts = model.includes("gpt-oss")
			? { messages, max_tokens: 16000, temperature: 0.2, reasoning: { effort: "high" } }
			: { messages, max_completion_tokens: 16000, temperature: 0.2, reasoning_effort: "high" };
		const out: any = await (ai as any).run(model, opts);
		const text = replyText(out);
		if (text) return { text, inTok: out?.usage?.prompt_tokens || 0, outTok: out?.usage?.completion_tokens || 0, model };
		cfErr = "empty reply";
	} catch (e) { cfErr = e instanceof Error ? e.message : String(e); }
	if (!groqKey) throw new Error(`Workers AI: ${cfErr}`);
	const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
		method: "POST", headers: { authorization: `Bearer ${groqKey}`, "content-type": "application/json" },
		body: JSON.stringify({ model: GROQ_OPEN_MODEL, messages, temperature: 0.2, max_completion_tokens: 8000, reasoning_effort: "medium" }),
	});
	if (!r.ok) throw new Error(`Workers AI: ${cfErr}; Groq ${r.status}: ${(await r.text()).slice(0, 200)}`);
	const j: any = await r.json();
	return { text: replyText(j), inTok: j?.usage?.prompt_tokens || 0, outTok: j?.usage?.completion_tokens || 0, model: `groq:${GROQ_OPEN_MODEL}` };
}

// Open models over-assign owners. Keep an owner only if their name (or an alias) is actually heard around that
// moment in the transcript or in the item's quote; inferred owners only with 4 or fewer attendees (same rule as the
// prompt). Anything else becomes Unassigned so staff decide, rather than trusting a guess.
const secsOf = (t: string) => { const [h, m, s] = (t || "").split(":").map(Number); return [h, m, s].some(isNaN) ? -1 : h * 3600 + m * 60 + s; };
function checkOwners(mn: MinutesT, org: Org, pieces: { start_s: number; text: string }[], attendeeCount: number) {
	for (const a of mn.action_items) {
		if (a.owner_basis === "none" || a.owner === "Unassigned") { a.owner = "Unassigned"; a.owner_basis = "none"; continue; }
		if (a.owner_basis === "inferred") { if (attendeeCount === 0 || attendeeCount > 4) { a.owner = "Unassigned"; a.owner_basis = "none"; } continue; }
		const base = a.owner.replace(/\s*\(.*\)\s*$/, "").trim();
		const staff = org.staff.find(s => s.name.toLowerCase() === base.toLowerCase());
		const names = [base.split(/\s+/)[0], ...(staff?.aliases || [])].filter(n => n && n.length > 1);
		const t = secsOf(a.timestamp);
		const near = pieces.filter(p => t < 0 || (p.start_s >= t - 120 && p.start_s <= t + 60)).map(p => p.text).join(" ");
		const hay = `${a.quote} ${t < 0 ? "" : near}`.toLowerCase();
		const heard = names.some(n => new RegExp(`\\b${n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(hay));
		if (!heard) { a.owner = "Unassigned"; a.owner_basis = "none"; }
	}
	// The recap is plain text (Outlook drafts render it); open models like to add markdown.
	mn.recap_email_body = mn.recap_email_body.replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#{1,6}\s+/gm, "");
	return mn;
}

export async function writeMinutesOpen(ai: Ai, groqKey: string | undefined, model: string, ...args: Parameters<typeof minutesBrief>) {
	const brief = minutesBrief(...args);
	const { $schema: _s, ...schema } = minutesSchema() as Record<string, unknown>;
	const messages: Msg[] = [
		{ role: "system", content: `${brief.system}\n\nBe thorough with action_items: go through the transcript from start to end, section by section, and capture every request someone agreed to, every "I'll / we'll / let me / can you" commitment, and every follow-up someone took on (including guests from outside companies). Missing a real task is worse than listing a borderline one, because staff review and skip extras. Still never invent a task or an owner.\n\nReply with ONE JSON object and nothing else (no prose, no code fences). It must match this JSON Schema exactly; use "" or [] when there is nothing to put:\n${JSON.stringify(schema)}` },
		{ role: "user", content: brief.user },
	];
	let cost = 0, problem = "";
	for (let attempt = 0; attempt < 2; attempt++) {
		const msgs: Msg[] = attempt ? [...messages, { role: "user", content: `Your last reply could not be used (${problem}). Reply again with only the corrected JSON object.` }] : messages;
		const r = await runOpen(ai, groqKey, msgs, model || OPEN_MODEL);
		const [pi, po] = PRICES[r.model] || PRICES[OPEN_MODEL];
		cost += r.inTok * pi / 1e6 + r.outTok * po / 1e6;
		const obj = firstJson(r.text);
		if (!obj) { problem = "not valid JSON"; continue; }
		const parsed = Minutes.safeParse(obj);
		if (parsed.success) return { minutes: checkOwners(parsed.data as MinutesT, args[0], args[3], (args[5] || []).length), cost, model: r.model };
		problem = parsed.error.issues.slice(0, 5).map(i => `${i.path.join(".")}: ${i.message}`).join("; ");
	}
	throw new Error(`Open model gave unusable minutes: ${problem}`);
}
