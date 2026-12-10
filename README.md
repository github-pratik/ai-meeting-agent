# AI Meeting Agent

**From a recorded staff meeting to approved CRM tasks, without anyone taking notes.**

Built for a small trade school's operations team. Anyone on the team opens a link on a phone or laptop
and taps Record. The agent transcribes the meeting as it happens, writes the minutes, and turns every
commitment into a proposed task with an owner and a due date. A person approves each one before it
becomes a Zoho CRM task, a calendar invite, or a recap email.

It runs in the cloud on free tiers. The minutes are written by Claude: either **Claude Code on your Claude
subscription** (the default, no API bill) or the Claude API, about **$0.03–0.20 per meeting**.

![Action review screen](docs/actions.png)

---

## The business problem

Staff meetings ran on personal notes. Everyone wrote down their own version, so:

- **Points were missed.** Each note covered what that person thought mattered.
- **Tasks had no clear owner or date.** "Can you send me the list by Thursday?" lived in one notebook.
- **Follow-up depended on memory.** Nothing reached the CRM, where the rest of the work is tracked.

The goal: one shared, accurate record of every meeting, and a short path from "we agreed to do X" to a
tracked task, without adding admin work or a new subscription.

## Architecture: hybrid, free-tier first

```mermaid
flowchart LR
    P[Phone or laptop<br/>browser recorder] -->|1-minute WAV pieces| W[Cloudflare Worker]
    W --> CF[Cloudflare Workers AI<br/>Whisper large-v3-turbo<br/><i>primary, free</i>]
    W -.->|only if Cloudflare fails| G[Groq Whisper<br/>large-v3-turbo<br/><i>backup, free</i>]
    CF --> DB[(Cloudflare D1<br/>meetings, transcript,<br/>minutes, approvals)]
    G --> DB
    DB -->|Stop pressed| C[Claude Code or Claude API<br/>structured minutes]
    C --> R{Staff review<br/>approve / edit / skip}
    R -->|approved| A[Claude Code<br/>meeting-agent MCP server<br/>+ Zoho / Microsoft 365 MCP]
    A --> T[(Zoho CRM task)]
    A --> O[Outlook invite]
    A --> E[Recap email]
```

| Layer | Service | Why this one | Cost |
|---|---|---|---|
| Hosting + page | Cloudflare Workers | Always on, works with the admin's laptop closed, one link for any device | Free |
| Speech-to-text | Cloudflare Workers AI, Whisper large-v3-turbo | Accurate on accents and staff names when given a name prompt | Free (~3.5 h audio/day) |
| Backup speech-to-text | Groq, Whisper large-v3-turbo | Steps in automatically if Cloudflare fails on a piece, so no minute is lost | Free tier |
| Storage | Cloudflare D1 (SQLite) | Meetings, transcript pieces, minutes and approval state | Free |
| Minutes | Claude Code (subscription) or Claude API | Reliable structured output; refuses to invent owners or tasks | Subscription, or ~$0.15 per hour on the API |
| Sign-in | Zoho accounts (OpenID Connect) | Staff use the work account they already have; no passwords stored | Free |
| Automation | The app's own MCP server (`/mcp`) | Claude Code lists approved items, creates them, and marks them done | Free |
| Actions | Claude Code + MCP connectors | CRM and email writes use the admin's signed-in connectors, so no credentials live in the web app | Existing licences |

**How a recording flows:** the page captures microphone audio at the device's native sample rate,
converts it to 16 kHz WAV itself, and uploads one piece every 60 seconds (retrying on bad Wi-Fi). Each
piece is transcribed while the meeting is still going, so minutes are ready about 15 seconds after Stop.
The Worker does almost no CPU work, which keeps it inside the free plan's limits.

**Forgotten recordings stop themselves.** Pressing Stop is still the normal way to end a meeting, but if nobody does:

| What happens | What the app does |
|---|---|
| No one talks | After 10 silent minutes a **Keep recording** prompt appears; with no answer the recording stops at 20 and the minutes are written |
| Laptop sleeps or the phone locks | Timers and audio both pause while asleep, so a 10+ minute gap means it slept; the recording stops on wake |
| Very long recording | Every recording stops at 4 hours |
| Tab closed, laptop never reopened | The 15-minute cron writes the minutes for any meeting with no new audio for 2 hours |
| Paused and forgotten | **Pause** keeps nothing and stops the timer; a pause longer than 90 minutes ends the recording (before the 2-hour server rule would) |

Silent minutes are left out of the minutes, and the page checks the meeting first so the minutes are never written twice.

## Tasks people actually own

A proposed task isn't anyone's job until its owner accepts it.

- **The owner accepts.** Only the named person (or a manager) can accept or edit their task. Handing an accepted task to
  someone else sends it back for them to accept. Unassigned tasks need a staff owner first; guests' commitments become a
  follow-up for the staff member who met them.
- **My tasks.** Each person has a page of tasks waiting for them, accepted, and recently done.
- **It lands where work is already tracked.** Accepting creates a Zoho CRM task for the owner (Zoho emails them) and a row
  in their tab of the team's Excel task plan on SharePoint. Edits, hand-offs, undo and deleting the meeting are mirrored;
  accepted follow-up meetings become Zoho calendar events with the staff invited.
- **Done flows both ways.** Mark it done in the app or close it in Zoho; a 15-minute Cloudflare cron pulls completions back
  and updates the sheet. It also retries anything that failed.
- **Finished rows tidy themselves (opt-in per tab).** For tabs listed in `TTP_CLEANUP_TABS`, a daily pass (first sweep
  after 11:00 UTC) hides every row marked Done, both people's own rows (status column headed "Update" or "Status") and the
  app's task rows, and deletes the whole row 30 days later. People's rows count from the day the pass first sees them Done
  (kept in D1); app rows count from when the task was done, and a deleted task is flagged so the sync never writes it back.
  Set a row back from Done and it reappears. Admins can run it by hand with the `tidy_sheet` MCP tool (dry run by default).
- **Safe by design.** Apart from that opt-in tidy, the app owns one small table per tab and never touches rows people typed. Each item syncs one at a
  time (a short lock plus a version number), writes back only its own fields, and every Excel change runs in one workbook
  session so reads see the latest writes. Microsoft access is an Entra app with `Sites.Selected`, granted write on one
  SharePoint site only; Zoho access is a Self Client limited to Tasks, Events and reading users.

## Key decisions, and why

- **Human approval before every write.** The AI proposes; a person decides. Wrong owners or invented tasks
  in a CRM are worse than no tasks, so nothing is created automatically.
- **One recorder, any platform.** In-person, Teams, Zoom or Zoho Meeting: put a phone in the room or
  open the page on the laptop running the call. No per-platform integration to maintain.
- **Owners come only from spoken names.** One microphone can't reliably tell voices apart, so the
  transcript has no speaker labels. Claude assigns a task only when a name is said ("Sam, can you…")
  and marks everything else *Unassigned* for the reviewer.
- **A second transcriber, not a second subscription.** Groq's free tier backs up Cloudflare. A weekly
  one-hour meeting uses under 5% of either free allowance.
- **Structured output, not free text.** Claude returns a validated schema (Zod / Pydantic), so every
  action item has a task, owner, ISO due date, priority and the exact quote it came from. Relative dates
  ("by Thursday", "next Tuesday") are resolved against the meeting date.
- **Pause, share, delete.** **Pause** during a recording keeps nothing until Resume (a break, an off-the-record moment).
  **Share** on a meeting copies its link (only people who can see the meeting can open it), copies the notes as text,
  opens an email with the notes addressed to the staff who attended, downloads a .txt, or opens a clean page to print
  or save as PDF. **Delete meeting** (the person who recorded it, or a manager) removes the transcript, minutes and
  items for good, and takes accepted tasks back out of Zoho and the Time Task Plan.
- **Recap email straight to Drafts.** Accepting a meeting's recap email creates it as a draft in the accepter's own
  Outlook (Microsoft Graph, Aptos 12), addressed to the staff who attended, ending with the meeting link and a
  "*Claude generated" line. Nothing is sent by the app. It needs the Graph app to hold **Application Mail.ReadWrite**
  through Exchange RBAC for Applications, scoped to a group of staff mailboxes (never a tenant-wide Mail permission in
  Entra); until then Accept still works and shows why no draft was made.
- **Private meetings.** When someone taps Record, a popup asks who can see the notes: everyone on staff (the
  default, for staff meetings) or only the people they pick (1:1s, small meetings). Leadership can always see
  everything. The server enforces it on every request; a hidden meeting looks the same as one that doesn't exist.
- **Sign in with the work account.** Staff sign in with Zoho (OpenID Connect, PKCE). Only emails on the staff list
  get in, and removing someone from the list signs them out everywhere. Managers (`"access": "all"`) add, change and
  remove people on the **Team** page, so a new hire doesn't need a redeploy. Someone with no Zoho account gets a
  **one-time sign-in link** from that page: it works once, expires in 7 days and gives a 30-day session. Opening it
  only shows a button; the button uses it, so email and chat link previews can't burn the link.
- **Org details are secrets, not code.** Staff names and emails, the admin key and API keys are deployment secrets.
  This public repo uses a fictional school.

### Options considered and rejected

| Option | Why not |
|---|---|
| Browser speech recognition (Web Speech API) | Free, but dropped names on accented speech (the name at the start of "…, you need to get it done today" was lost) |
| Whisper in the browser (transformers.js, WebGPU) | ~585 MB first download, slow on phones, repetition loops |
| Hugging Face / OpenRouter | No usable free speech-to-text tier |
| Gemini free tier | Its terms allow human review of inputs and advise against personal data; staff meetings name students |
| Paid transcription APIs | Not needed: free tiers cover the volume |
| Render free tier | Sleeps when idle, 512 MB memory, files wiped on restart |
| Zoho Meeting recordings | Recording is off by default; transcripts have no speaker labels; only covers online meetings |

## Results so far

| | |
|---|---|
| Transcription speed | ~3 s per 1-minute piece on Cloudflare, ~0.6 s on Groq |
| Minutes ready after Stop | ~15 s |
| Name accuracy | A test sentence naming three staff members and a batch code: every name correct on both engines with a names-only prompt (names withheld here) |
| Due dates | "by Friday" → Nov 13, "next Tuesday" → Nov 17, from a Tuesday Nov 10 meeting |
| Cost of the AI minutes | **$0.03** for a short test meeting |
| Invented tasks | **None**: Claude proposed no task for a request nobody agreed to |

It hasn't run on a real staff meeting yet; the next step is a pilot with the team.

## Lessons from testing

- **Don't force the phone's sample rate.** Asking iOS Safari for a 16 kHz audio context produced gibberish
  transcripts. Capturing at the native rate and downsampling in the page fixed it.
- **Shorter prompts beat longer ones on Groq.** Sending staff names plus a vocabulary list made Groq drop
  the first name in a sentence; a names-only prompt got every name right.
- **The AI must not "help" too much.** Early runs added an open question nobody asked, and a duplicate
  "put it on the calendar" task alongside the calendar invite itself. Explicit prompt rules fixed both.
- **Synthetic voices flatter speaker separation.** In the earlier local version, four text-to-speech voices
  separated perfectly, but one real person in a room was split into two "speakers". That's why owners now
  come from spoken names, not voice labels.
- **Check what existing automations do with your records.** A CRM rule closed every open task on a lead
  when the lead's status changed, which would have silently erased meeting tasks. The agent now warns
  before linking a task to a lead.
- **A recording clock is not a recording.** A laptop meeting was left running overnight and the page showed
  18 hours, but the laptop had gone to sleep after two; only those two hours of audio were ever sent. The page
  now watches for silence and sleep gaps and stops itself, and the server finishes anything left open.
- **Shared spreadsheets have merged cells.** Adding a table row makes Excel insert cells, and it refuses when
  merged cells would move. The sync now fills a blank table row first, or writes just below the table and
  re-wraps the table around it, so nothing is ever inserted or shifted.
- **Phone sign-in has to forgive paste.** A password field hid typos and pasted extra text. A plain field
  that extracts the code from whatever is pasted, plus a one-tap sign-in link, fixed it.

## Screenshots

| Home | Minutes | Phone |
|---|---|---|
| ![Home](docs/home.png) | ![Minutes](docs/minutes.png) | ![Phone](docs/mobile.png) |

## Run it

### Cloud (recommended)

Needs a Cloudflare account, the [`cf` CLI](https://www.npmjs.com/package/cf), a Claude API key and,
optionally, a Groq API key.

```bash
cd cloud && npm install
cf auth login
cp .env.secrets.example.json .env.secrets.json   # fill in keys, Zoho client, admin key and your staff list (git-ignored)
cf deploy --secrets-file .env.secrets.json
```

**Task sync (optional).** Fill the `ZOHO_*` keys (Self Client: `ZohoCRM.modules.Tasks.ALL,ZohoCRM.modules.Events.ALL,ZohoCRM.users.READ`)
and/or the `MS_*` keys (Entra app with Application permission `Sites.Selected`, then grant it `write` on your site with
`POST /sites/{site-id}/permissions`). Give each staff entry a `sheet_tab`. Leave a side empty to switch it off.

Staff sign in with Zoho. Register a **server-based** client at https://api-console.zoho.com with redirect URI
`https://<your-worker>/auth/callback` and put its id and secret in `.env.secrets.json`. Each staff entry in
`ORG_CONFIG` needs the `email` they sign in with; `"access": "all"` lets someone see every meeting. `ORG_CONFIG.staff`
is only the starting list: once a manager saves a change on the Team page (or with the `save_staff` / `remove_staff`
MCP tools), the list lives in D1 and wins over the secret.

**MCP server.** The Worker also serves a remote MCP endpoint at `/mcp` (Streamable HTTP, stateless) for Claude Code:

```bash
claude mcp add --transport http --scope local meeting-agent https://<your-worker>/mcp --header "x-admin-key: <ADMIN_API_KEY>"
```

Tools: `list_meetings`, `get_meeting`, `get_transcript`, `list_approved_actions`, `update_action`, `regenerate_minutes`,
`minutes_queue`, `get_minutes_brief`, `save_minutes`, `set_meeting_access`, `update_meeting`, `delete_meeting`, `list_staff`,
`save_staff`, `remove_staff`, `make_sign_in_link`, `get_name_hints`, `set_name_hints`, `sync_now`, `app_status`.

**Who writes the minutes (`MINUTES_MODE`).** Three options:
- `open` (the default): the Worker writes the minutes itself with **gpt-oss-120b**, an open-weights model on
  Cloudflare Workers AI, through the same `AI` binding Whisper uses (no extra key). Groq's hosted gpt-oss-120b is the
  backup when `GROQ_API_KEY` is set. Roughly 1-2 cents and 2 minutes per hour of meeting. Open models assign owners
  too eagerly, so a code check (`checkOwners`) clears any owner whose name is not actually heard near that task, and
  inferred owners are only kept with 4 or fewer attendees.
  On Cloudflare's free Workers plan only gpt-oss-class models are available (set `OPEN_MODEL` to try another
  Workers AI model on the paid plan). Groq's free tier caps a request at 8,000 tokens a minute, so the backup only
  rescues short meetings; minutes that fail are retried automatically once an hour for 3 days.
- `claude-code`: a stopped meeting shows "minutes coming" and waits in a queue. A scheduled Claude Code task, running
  on your Claude subscription, checks the queue: `minutes_queue` → `get_minutes_brief` (the same instructions, name
  hints and JSON schema every path uses) → writes the minutes → `save_minutes`, which validates them against the
  schema. The computer running Claude Code has to be on.
- `api` (with `ANTHROPIC_API_KEY`): the Worker calls the Claude API itself and minutes arrive about 15 seconds after Stop.

To compare paths on a real meeting without saving anything, an admin can call
`POST /api/meetings/<id>/preview-minutes` (optionally `?mode=api`).
A typical run: list approved items → create each one in the CRM or Outlook (with the user's OK) → `update_action`
marks it done, and the web page shows it.

**Name hints (optional).** Push the CRM's current leads, students and employers so the minutes spell them
exactly as the CRM does and don't merge first names said in a row into one person:
`PUT /api/hints` with `{ "people": [{ "name": "...", "note": "lead" | "<batch code>" }], "employers": ["..."] }`
(admin key, or the `set_name_hints` MCP tool). The list lives only in the database, never in the repo.

### Local, on-premises (Apple Silicon Mac)

The first version runs everything except the minutes on a local Mac, including speaker separation:
MLX Whisper, plus pyannote segmentation and TitaNet embeddings via sherpa-onnx. Use it when audio
must not leave the building.

```bash
./setup.sh                                   # env + speaker models
# put ANTHROPIC_API_KEY in .env
.venv/bin/python app.py --config config.demo.json   # http://localhost:4610, opens the sample meeting
```

The sample meeting in `examples/` is synthetic: a fictional school, fictional staff, and text-to-speech voices.

## Tech stack

**Cloud:** TypeScript · Cloudflare Workers, Workers AI (Whisper large-v3-turbo) and D1 · Groq API · Vite ·
Anthropic Claude API (structured outputs, Zod) · vanilla JS + Web Audio

**Local:** Python · Flask · MLX Whisper · sherpa-onnx (pyannote segmentation 3.0, NVIDIA TitaNet) · ffmpeg

**Actions:** Claude Code + MCP (Zoho CRM, Microsoft 365)

## Roadmap (open issues, contributions welcome)

- [#1](https://github.com/github-pratik/ai-meeting-agent/issues/1) Test the in-browser **Online call** capture on real Teams/Zoom/Meet calls
- [#2](https://github.com/github-pratik/ai-meeting-agent/issues/2) Import **Microsoft Teams transcripts** automatically (real speaker names)
- [#3](https://github.com/github-pratik/ai-meeting-agent/issues/3) Research: Meeting Agent **joins the call** as a notetaker
- [#4](https://github.com/github-pratik/ai-meeting-agent/issues/4) **Two-way** Zoho task sync (due date, owner, reopen)
- [#5](https://github.com/github-pratik/ai-meeting-agent/issues/5) Refresh **name hints** automatically *(good first issue)*
- [#6](https://github.com/github-pratik/ai-meeting-agent/issues/6) Optional **desktop helper** for system audio (parked)
- [#7](https://github.com/github-pratik/ai-meeting-agent/issues/7) Free **speaker separation** for in-room meetings
- [#8](https://github.com/github-pratik/ai-meeting-agent/issues/8) Import a **Zoom / Meet transcript** file *(good first issue)*

## License

[MIT](LICENSE). Contributions welcome: pick an issue from the roadmap above.

---

Built by **Pratik Patil**, CRM & automation.
