# OpenHands dashboard

A small self-hosted web app that shows what your [OpenHands Cloud](https://app.all-hands.dev) agents are doing,
and gives Claude (or any script) a cheap way to wait for them instead of polling OpenHands itself.

- **One place for the API key.** The OpenHands key lives only in the container. The browser and API callers never see it.
- **Background sync.** Running conversations are polled every 20 s, the conversation list every minute (every 5 minutes
  when nothing runs). Conversations, steps and status changes are kept in SQLite in a volume.
- **Web UI for the LAN.** A list of conversations (status, repository and branch, PR, last activity) and a live step view
  (messages, commands, file edits, output). Switching between conversations is one click. Alerts appear in the page
  with a sound, plus browser notifications where the browser allows them (see [Notifications](#notifications)).
- **MCP server for Claude.** The same operations as MCP tools at `/mcp` (see [MCP server](#mcp-server)).
- **API for Claude.** A one-line-per-task summary, a long-poll that returns when a task finishes, errors, gets stuck,
  opens a PR or reaches a budget level, the state of one conversation, the step list of one conversation, and a way to
  send a follow-up message to it.
- **Access control.** Web login (scrypt-hashed admin password from the environment), a separate bearer token for the API,
  CSRF tokens plus same-origin checks on browser requests that change something, and login throttling.

No npm dependencies: it uses Node's built-in `http`, `crypto` and `node:sqlite`.

## Setup

You need three values:

| Variable | What it is |
| --- | --- |
| `OPENHANDS_API_KEY` | Your OpenHands Cloud API key (app.all-hands.dev > Settings > API keys). |
| `ADMIN_PASSWORD_HASH` | Hash of the web login password (user name `admin`, or set `ADMIN_USER`). |
| `API_TOKEN` | A random token, at least 24 characters, for Claude's API calls. |

Create the password hash and a token with Node 22.13 or newer:

```sh
node scripts/hash-password.js --token
```

It asks for the password (hidden) and prints `ADMIN_PASSWORD_HASH=...` and `API_TOKEN=...`. The hash contains no `$`,
so it can be pasted into `.env` or a compose environment as is. Without Node locally, build the image and run the same
script inside it: `docker run --rm -it openhands-dashboard:local node scripts/hash-password.js --token`.

Each secret can also come from a file, for example a Docker secret: `OPENHANDS_API_KEY_FILE`, `ADMIN_PASSWORD_HASH_FILE`,
`API_TOKEN_FILE`.

Other settings are listed in [.env.example](.env.example).

## Deploy

### As a stack in Bosun

1. In Bosun, open the Docker host and add a stack from **Git**:
   - repository `https://github.com/reallango/openhands-dashboard`, branch `main`, compose file `compose.yaml`;
   - environment: the lines from `.env.example` with your values filled in (at least `OPENHANDS_API_KEY`,
     `ADMIN_PASSWORD_HASH`, `API_TOKEN`; optionally `HOST_PORT`, `DEFAULT_REPO`, `DEFAULT_BRANCH`).
2. Deploy. Bosun builds the image from the repository and starts it. Data stays in the `data` volume across updates.
3. Open `http://<host>:3077` and sign in.

To update, use the stack's **Update from source and redeploy** action: Bosun fetches the branch, rebuilds the image and
restarts it with the stored environment. (Deploying the stack again does not rebuild an image that already exists.)

### With Docker Compose

```sh
git clone https://github.com/reallango/openhands-dashboard && cd openhands-dashboard
cp .env.example .env   # fill in the values
docker compose up -d --build
```

### Without Docker

```sh
OPENHANDS_API_KEY=... ADMIN_PASSWORD_HASH=... API_TOKEN=... DATA_DIR=./data node src/server.js
```

## MCP server

The dashboard is also an MCP server (Streamable HTTP) at `http://<host>:3077/mcp`, so Claude can use it as tools
instead of writing HTTP calls. It takes the same `API_TOKEN` as the HTTP API, as a bearer header.

| Tool | What it does |
| --- | --- |
| `list_tasks` | One line per active or recent task (`all: true` for every conversation), then the account line. Same as `/api/summary`. |
| `wait_for_tasks` | Blocks until one of `ids` does something from `events` (default: finishes, errors, gets stuck or stalled, waits for input, opens a PR, hits a budget warning, is cancelled, or its start fails), or until `timeout_sec` (default 600). Same as `/api/wait`, including `since` and `format`. |
| `get_steps` | The steps of one conversation (`id`, optional `since`, `limit` default 50, `full`). |
| `get_state` | Everything about one conversation in one call: both ids, status and since when, execution and sandbox status, repo and base branch, PRs, cost, model, the current run's iteration budget, the full latest agent message and the latest error. `format: "json"` for the object. `checkpoints` and `git` are placeholders until part 2. Same as `/api/state`. |
| `start_task` | Starts a conversation (`brief`, optional `repo`, `branch`, `title`, `max_budget_usd`). Uses one of the daily sandboxes; refused when they are used up. The reply says how many were left before this one. |
| `get_account` | The OpenHands account in detail: plan, daily sandboxes used/left with the exact reset time, credits, subscription, when it was checked, and any errors. `refresh: true` asks OpenHands now (at most every 30 s). Same as `/api/account?format=text`. |
| `send_message` | Sends a follow-up user message to an existing conversation (`id`, `message`), resuming a paused sandbox first. Returns the cursor to pass to `wait_for_tasks`. |

Add it to Claude Code for your user (all projects):

```sh
claude mcp add --transport http --scope user openhands http://192.168.1.161:3077/mcp --header "Authorization: Bearer <API_TOKEN>"
```

Or put the token in an environment variable and reference it from `.mcp.json` or `~/.claude.json`
(`${VAR}` is expanded in headers):

```json
{
  "mcpServers": {
    "openhands": {
      "type": "http",
      "url": "http://192.168.1.161:3077/mcp",
      "headers": { "Authorization": "Bearer ${OPENHANDS_DASHBOARD_TOKEN}" }
    }
  }
}
```

**Long waits.** Claude Code aborts an HTTP tool call that sends nothing for 5 minutes. When the client asks for
progress (it sends a progress token and accepts an event stream), `wait_for_tasks` streams a progress notification
every 25 seconds and can wait up to 1800 seconds in one call. A client that sends no progress token is capped at 280
seconds; the reply then says why it stopped and which `since` to pass on the next call.

**Iteration budget.** OpenHands caps the agent at `max_iteration_per_run` (500 by default) **per run**, not per
conversation. The counter is a local variable in `LocalConversation._run()` and is reset by every new run, so a
follow-up message starts again at 0 while the conversation's context window is kept. One agent step (one LLM response)
can emit several actions that share an `llm_response_id` (parallel tool calls), so the dashboard counts steps: distinct
`llm_response_id` values of `ActionEvent`s plus the agent's own `MessageEvent`s since the current run started (the latest
`Status: running` row that does not directly follow another one). The cap comes from `MAX_ITERATIONS`, or from the
number in the `MaxIterationsReached` error when OpenHands told us the real one.

The endpoint answers with plain JSON (no event stream) and keeps no sessions. It refuses requests without the token,
cross-origin browser requests, and anything but POST.

## API for Claude

Every call needs `Authorization: Bearer <API_TOKEN>`. Replies are short plain text by default; add `format=json` for JSON.
IDs can be a conversation id, a start-task id (from `/api/start`), or the first 8 or more characters of either.

### `GET /api/summary`

One line per active task, plus finished or failed tasks from the last 24 hours (`RECENT_HOURS`). `?all=1` lists everything.

```
50cbebe492564ea7899d24a87d57ff53 (start 5ecf4ec8) running (started 12m ago, last activity 8s ago) reallango/Bosun@dev it 312/500 "Widgets: looks, sparklines" | last step: $ npx vitest run
5ecf4ec8518241aba523f615a049e23b finished 19m ago reallango/Bosun@dev PR#47 "Docker: one copy of the rebuild logic"
account: free plan, sandboxes 2/20 used today (18 left, resets in 20h48m), credits $0.00 (checked 2m ago)
cursor=12
```

The age is the time since the last activity; a task that is still active also shows when it started. A conversation
that came from a start task shows the start task id shortened to 8 characters next to its own id (wait replies and
`get_state` print both in full). An active or failed conversation adds `it used/max`, the iterations of its current run,
and from 70% (`BUDGET_WARN_PCT`) also `!! 71% of this run's iterations used`. A conversation that hit the cap says so:
`| hit the iteration limit of this run; send_message starts a new run (counter restarts, context is kept)`.

The `account` line is described under [`GET /api/account`](#get-apiaccount).

Statuses: `setting up`, `running`, `waiting` (the agent waits for input or confirmation), `stalled` (running but no
activity for 20 minutes, `STALLED_MINUTES`), `stuck`, `error`, `finished`, `paused` (sandbox paused, nothing running).

### `GET /api/wait?ids=<id>,<id>&timeout=600[&since=<cursor>][&events=...][&format=json]`

Long-poll. It returns as soon as one of the listed tasks does something from `events`; otherwise after `timeout` seconds
(max 1800). Leave `ids` empty to wait for any task.

`events` is a comma-separated list of the kinds that wake the waiter: `finished`, `error`, `stuck`, `waiting`, `stalled`,
`pr`, `budget`, `cancelled`, `checkpoint`, `start_error`. The default is all of them except `checkpoint` (checkpoint
pushes are frequent, so they are opt-in). An unknown name is a 400 that lists the allowed ones.

```
changed: 50cbebe492564ea7899d24a87d57ff53 running -> finished "Widgets: looks, sparklines"
cursor=13
50cbebe492564ea7899d24a87d57ff53 (start 5ecf4ec8) finished 0s ago reallango/Bosun@dev PR#48 "Widgets: looks, sparklines"
ids: conversation_id=50cbebe492564ea7899d24a87d57ff53 start_task_id=5ecf4ec8518241aba523f615a049e23b
```

Without `since`, a listed task that is already in a requested state answers at once, so a wait never hangs on a task
that is already done. To keep waiting for the other tasks, pass the `cursor` from the previous reply as `since`: then
only changes after it count.

A timeout reply says so and leaves out the agent's latest step, which would look like news but is not:

```
timeout after 600s: no matching event (cursor unchanged: 13)
cursor=13
50cbebe492564ea7899d24a87d57ff53 running (started 12m ago, last activity 3m ago) reallango/Bosun@dev it 312/500 "Widgets: looks, sparklines"
ids: conversation_id=50cbebe492564ea7899d24a87d57ff53 start_task_id=5ecf4ec8518241aba523f615a049e23b
```

`format=json` returns the same as one object: `{ "timed_out": false, "reason": "changed", "cursor": 13, "changes":
[ { "seq", "at", "task_id", "conversation_id", "start_task_id", "kind", "old", "new", "text" } ], "tasks": [ ... ] }`,
where each task is the `/api/conversations/<id>` view plus `started_at`, `last_activity_at` and `status_since` as
absolute ISO times.

### `GET /api/state?id=<id>[&format=json]`

Everything the dashboard knows about one conversation: `conversation_id`, `start_task_id`, `title`, `status`,
`status_since`, `execution_status`, `sandbox_status`, `repo`, `base_branch`, `prs` (`[{number, url}]`), `cost`, `model`,
`created_at`, `updated_at`, `last_activity_at`, `iterations` (the current run's `{used, max, left, pct, scope:
"run", run_started_seq}`), the full text of the latest agent message (`last_agent_message`), and `last_error`
(`{title, body}` or null). `checkpoints` is `[]` and `git` is `{"available": false, "reason": "not implemented in
part 1"}` until part 2 adds them. Same as the `get_state` MCP tool.

### `GET /api/conversations/<id>/events[?since=<cursor>][&limit=200][&full=1]`

The conversation's steps, one per line with the first 300 characters of the output (`full=1` for everything). Without
`since` it returns the latest `limit` steps; with `since` only newer ones. Use it when something looks wrong.

### `GET /api/account[?refresh=1][&format=text]`

The OpenHands account, checked every 5 minutes (`ACCOUNT_POLL_SEC`); `refresh=1` asks OpenHands now (at most every
30 s), and `format=text` gives the same text as the `get_account` MCP tool. It is not checked right after a start, because
OpenHands counts a new sandbox only after a while; the web UI shows the same in its header.

```json
{ "plan": "free", "quota": { "daily_limit": 20, "used_today": 2, "remaining": 18, "reset_at": "2026-11-30T00:00:00+00:00" },
  "credits": 0, "subscription": null, "checkedAt": "...", "error": null }
```

- `quota` comes from `GET /api/quota/status`, the route behind the "Quota" page in OpenHands Cloud settings (daily
  sandbox limit, today's usage, reset time). It is not in the public API docs, so it may change; if it fails, the
  dashboard leaves the quota out and says why in `error`. Past `reset_at` the count is taken as reset until the next check.
- `credits` is the prepaid balance in USD from `GET /api/billing/credits`.
- `plan` is worked out, since OpenHands has no plan name in its API: `subscription` when
  `GET /api/billing/subscription-access` returns a live subscription, `credits` when the prepaid balance is above 0,
  `free` otherwise, and `null` when that cannot be told (e.g. on a self-hosted OpenHands without these routes).

`/api/start` and `start_task` refuse with 429 once the quota shows no sandboxes left before `reset_at`.

### `POST /api/start`

Starts a conversation (this uses one of the daily sandboxes, and credits on a paid plan). JSON body:
`{ "repo": "owner/name", "branch": "dev", "title": "...", "brief": "...", "max_budget_usd": 5 }`. `repo` and `branch`
default to `DEFAULT_REPO` and `DEFAULT_BRANCH`. `max_budget_usd` is optional and is sent to OpenHands as
`max_budget_per_run` (a hard USD ceiling for the run); it is left out when not given. The start request has no
max-iterations field. Returns `{ "start_task_id": "...", "status": "WORKING", "conversation_id": null }`;
pass the `start_task_id` to `/api/wait` right away.

### `POST /api/conversations/<id>/messages`

Sends a follow-up user message to an existing conversation and starts the agent again, for example to ask it to commit,
push and open the PR after it errored. JSON body: `{ "text": "commit and push, open the PR" }`. A paused sandbox is
resumed first; the call waits up to 90 seconds for it to run. Returns
`{ "conversation_id": "...", "resumed": true, "cursor": 12 }`. Pass the `cursor` to `/api/wait` as `since` to wait for
the next change. A start task with no conversation yet answers 409, and OpenHands errors answer 502.

The message goes through the app server's `POST /app-conversations/<id>/send-message` proxy, which forwards it to the
agent server's `POST /api/conversations/<id>/events`. Neither the OpenHands API key nor the sandbox session key is
exposed to the browser or to API callers.

### Example (PowerShell)

```powershell
$h = @{ Authorization = "Bearer $env:OPENHANDS_DASHBOARD_TOKEN" }
Invoke-RestMethod "$env:OPENHANDS_DASHBOARD_URL/api/summary" -Headers $h
Invoke-RestMethod "$env:OPENHANDS_DASHBOARD_URL/api/wait?ids=50cbebe4&timeout=900" -Headers $h -TimeoutSec 960
```

## Notifications

Browsers only allow notifications on HTTPS pages (or `localhost`). On plain `http://<lan-ip>:3077` the page still shows
alerts as banners with a sound and a count in the tab title. For real notifications, put the dashboard behind an HTTPS
reverse proxy and set `COOKIE_SECURE=true`.

## Security notes

- The OpenHands key is read from the environment or a file and sent only to `OPENHANDS_API_BASE`. It is never logged or
  returned by any endpoint. Raw OpenHands events are never stored either, because some of them carry the agent's LLM
  key: only short summaries of steps are kept.
- Sessions: a random cookie (`HttpOnly`, `SameSite=Strict`, `Secure` when `COOKIE_SECURE=true`). The database keeps only
  its SHA-256. Requests that change something from the browser need the session's CSRF token and a same-origin `Origin`.
- The API token only works for `/api/*`, and is compared in constant time.
- After 5 failed logins from an address, further attempts wait longer and longer (up to 15 minutes).
- The container runs as the `node` user with a read-only root file system and no Linux capabilities.
- Agent output is shown with `textContent` only, and a strict Content Security Policy blocks inline scripts.
- It is meant for a trusted LAN. Do not expose it to the internet without HTTPS in front of it.

## License

MIT
