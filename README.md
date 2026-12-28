# Model router

One OpenAI-compatible base URL and one bearer key for Pi. The router runs no models.
It looks up the requested model ID, substitutes the upstream model name and key,
and streams the response back unchanged. The response can show the upstream name.
Direct requests remain pinned. Virtual models select from eligible local servers.

## Automatic model selection

Open **Servers → Library → Automation → Configure** on each automatic local
route. On DietPi, get the edit code with `ssh dietpi '~/router/routes unlock'`.
Save the configuration and refresh `/model` in Pi. No service restart is needed.
The **Edit** button on the server card can disable loading and idle unloading
even if the library is unreachable.

| Loading policy | What a request can do |
| --- | --- |
| Off (default) | Keep catalog routing disabled for this server. Ordinary direct and virtual requests continue using online models. |
| Load only when empty | Load a requested model if the server is empty, or reuse the requested model if already loaded. Never replace another loaded model. |
| Allow replacement when idle | Also switch away from an unpinned model once routed work finishes. This can restart the backend. |

With loading enabled, **Library** shows catalog IDs. Select an entry such
as `router/catalog/glm-5.3-flash/Maya-S24` in Pi. For OpenAI Chat Completions
send `catalog/glm-5.3-flash/Maya-S24` as the model. Use the exact ID returned
by `GET /v1/models`. The catalog excludes incomplete configurations and
ambiguous duplicate variants on a server. An entry with `available: false`
is installed but currently blocked. Client keys need a matching route or
upstream model grant. A route-wide grant covers all installed variants.
Reserve the route ID `catalog` for this feature.

When multiple servers offer the same model and variant, the router prefers
a loaded copy, then less busy servers and more reported free memory.
Catalog and preset requests hold exclusive access to that server through
the response. Requests waiting behind them use the queue and wait limits
in routing.json (defaults of 8 requests and 30 seconds without that file).
Long loads can exceed the queue deadline. Increase waitMs up to 300000
if needed. A client timeout cannot cancel a switch already sent upstream.
Maya switches by configuration, Strata can reload its configured model,
and llama.cpp router mode can unload one previous model before loading
another. A failed switch can leave a server empty. The router cannot track
clients that bypass it or protect a conversation between requests.

**Keep loaded** protects selected variants from automatic replacement and
idle unloading. It does not start them at boot. Manual library actions
remain available. The idle timer is independent of loading and defaults to
zero (disabled). It measures inactivity per server, checks once a minute
and resets on restart. RAM and VRAM limits use reported free GiB before
loading. A nonzero minimum requires a valid reading. They are minimums,
not estimates of whether a model fits. Maya and Strata must also confirm
the engine is idle or unloaded. Use one router per managed endpoint to
avoid conflicting operations.

Example `automation` object inside a followLoaded route in routes.json
(the dashboard stores pinned configuration references in the array):

```json
{
  "automation": {
    "mode": "empty",
    "idleMinutes": 0,
    "minRamGiB": 0,
    "minVramGiB": 0,
    "pinned": []
  }
}
```

Valid modes are `off`, `empty` and `replace`. Previously authorized
on-demand presets keep their behavior until you save an automation
policy. After that, its limits also apply to automatic presets.

## Server management

Open **Servers → Manage** on a local route. **Library** still handles
model selection, load/unload, automation and presets. **Manage** controls
startup settings, devices, service lifecycle and host power. Only controls
supported by that server and its host binding appear.

| Server | Available controls |
| --- | --- |
| Maya with the engine settings API | Current model's context, parallel slots, GPU selection, CPU threads, prompt chunk size and reserved VRAM where supported. GPU telemetry comes from the server. |
| Linux llama.cpp with the supplied launcher | Start, stop, restart, context, slots, CPU threads, batch size, GPU layers and NVIDIA GPU visibility. |
| Existing Linux systemd service | Start, stop and restart. Keep its existing startup configuration. |
| Any bound LAN machine | Wake-on-LAN with a configured MAC and broadcast address. |
| Linux host with explicit power permission | Reboot or power off the entire computer. |

### Applying changes

Run `~/router/routes unlock` on the router host, or
`ssh dietpi '~/router/routes unlock'` for DietPi. Enter the edit code,
change the values and choose **Preview settings**. Check the changes,
type the route ID and confirm. Maya validates the complete settings in
dry-run mode before saving. Saving its running model may restart the
engine. The Linux helper validates the settings and saves them for the
next service start. Preview cannot predict memory fit or guarantee a
successful startup. Refresh after an action to check actual service state.

The router checks its own active and queued requests across routes on
the same IP. For disruptive actions on a running engine it also checks
`/slots` for llama.cpp or `/metrics` for Maya and Strata. The router
cannot see unrelated applications, external jobs on other ports or
unsaved work. Power controls affect everyone on the machine. Manage
hosts only over a trusted network or an SSH tunnel. The dashboard uses
HTTP and the edit code authorizes changes.

### Wake-on-LAN and SSH bindings

Bindings are private to each router installation. Copy and adapt
`servers.example.json` as `.servers.json` next to `routes.json`. Set
permissions to 0600. The object key must be the route ID and `baseUrl`
must match exactly. Only include the options you need.

- Set `mac` and `broadcast` together for Wake-on-LAN. The router sends a
  magic packet on UDP port 9. Use a router on the same LAN as the host.
  Wake support must already be enabled on the machine.
- Set `ssh` to an SSH host alias configured on that router. Use a
  dedicated account or restricted key, an already verified host key
  and noninteractive authentication. The SSH command always runs
  `~/.local/bin/llm-router-host`. The browser cannot provide SSH commands,
  credentials, executable paths, service names or arbitrary flags.
- Leave `power` false unless you intend to allow whole-machine actions.
  Reboot and power off require `power: true` in both configuration files
  and permission from the host OS. The helper does not use sudo.
- Bindings are read on demand. A changed route address invalidates the
  old binding until the file is updated.

### Linux host setup

The helper needs Python 3 and systemd on the inference computer. Install
the files **on that host** under the same account used for SSH. The
example uses the route ID `workstation`. Run these commands from a copy
of this repository or transfer the named files first.

```sh
install -d -m 700 ~/.local/bin ~/.config/llm-router
install -m 700 llm-router-host ~/.local/bin/llm-router-host
```

For an **existing service**, create `~/.config/llm-router/workstation.json`
with only its unit and permissions, for example
`{"unit":"llama-server.service","system":true,"power":false}`.
Omit `system` for user services. Use a service account with permission
to manage only the intended unit. Do not start a second listener.

For a **new managed llama.cpp service**, use this alternative setup.

```sh
install -d ~/.config/systemd/user
install -m 644 llama-router@.service ~/.config/systemd/user/
install -m 600 host.example.json ~/.config/llm-router/workstation.json
```

Edit the JSON on the host. Set the executable, model, listening address,
port and API key file to the actual absolute paths and network settings.
Keep the key in a separate restricted file. Check your build's
[llama-server options](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md).
Keep managed flags out of the base command. The helper appends them
from the settings and uses `CUDA_VISIBLE_DEVICES` for selected NVIDIA
devices when `nvidia-smi` is available. Leave numeric overrides null
to use engine defaults.

```sh
systemctl --user daemon-reload
systemctl --user enable --now llama-router@workstation.service
```

For either setup, test the read-only status call from the router host.

```sh
printf '%s\n' '{"id":"workstation","action":"status"}' | ssh -T workstation '~/.local/bin/llm-router-host'
```

When using a dedicated SSH key you can restrict it on the inference host
with `restrict,command="/home/USER/.local/bin/llm-router-host"` in
`authorized_keys` using the actual absolute path. Keep the helper and its
configuration writable only by the intended account. User services need
a running user manager to remain available after logout. Settings saved
through Manage live in `~/.config/llm-router/workstation.settings.json`.
If the service cannot start, restore the previous settings or move this
override aside and restart the service with the original configuration.

## Model library and on-demand loading

Open [the dashboard](http://127.0.0.1:8787/) and select **Library** on a server.
The terminal can show the same inventory while the router is running.

```sh
~/router/routes library maya
~/router/routes library ryzen
~/router/routes unlock
```

The first two commands are read-only. For a change, enter the ten-minute
edit code from the last command and confirm the selected operation. Choose
the quantization as well as the model name. **Unload** releases memory.
It does not delete files. A backend may load the model again on inference.

| Backend | Controls |
| --- | --- |
| Maya | Discover configured models and quantizations, switch when automatic restarts are available, load, unload, and change the active context within the server's advertised range |
| Strata on Ryzen | Load or unload its one configured model. Change the startup configuration on Ryzen to select another model or change engine context |
| [llama.cpp router mode](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) | List registered models and load or unload a model by ID. With multiple loaded models, use fixed inference routes or unload the others for a single automatic alias |

Management requires an automatic route pointing to a private or loopback
IP with a direct /v1 endpoint. Remote management must be supported by the
server and permitted by its key. Incomplete configurations and Maya
configurations on a different port cannot be activated here. Changing Maya's
context persists the new size on Maya and reloads the engine. A switch may
restart the remote service and affect all its users. The router checks
its own active and queued requests, checks Maya and Strata's busy flags,
and blocks new inference on that origin during a change. Clients talking
directly to the remote server can still race these checks. If a change
times out, refresh the library before retrying. It may still be in progress.

### Named inference presets

1. Select **New preset** on a usable configuration. Name it, for example,
   `work`. Choose an output cap and optional temperature, top P, top K and
   min P. Blank sampling controls leave upstream defaults in place.
2. **Load on demand** is off by default. Enable it only if requests with
   the primary key should be able to replace the running model on this
   server. The first request may wait several minutes for a verified load.
3. Save with the edit code. Open /model in Pi and select `router/maya/@work`,
   or send `"model": "maya/@work"` to Chat Completions. Without automatic
   loading, the preset requires its exact configuration to be loaded already.

Presets are stored per route in routes.json. They are separate from
capability profiles. Explicit request sampling parameters override preset
defaults. The output cap still applies. Only the primary key can list
or invoke presets. Virtual routing never activates them. Delete a preset
with **Remove** under Saved presets. This leaves model files intact.
A change to the server URL or remote configuration identity can invalidate
a preset. Recreate it for the intended configuration.

## Smart routing in Pi

Open /model or run `pi --list-models router`. The virtual models work on
POST /v1/chat/completions. Other endpoints still use direct routes.
Each virtual request can select a different server, including turns in the
same conversation. Use the full direct model ID to keep the conversation
on a particular model. The response header X-Router-Route identifies the
server. The response body and streamed events retain the upstream ID.

| Pi model | Selection |
| --- | --- |
| `router/auto` | Prefer capacity and low load, then score models using configurable weights |
| `router/task` | Detect the task locally and select a permitted local server |
| `router/fast` | Lowest measured first-token latency among servers with capacity |
| `router/coding` | Coding probe pass rate, then configured route preference |
| `router/vision` | Requires advertised image support |
| `router/reasoning` | Requires advertised reasoning support and prefers higher reasoning probe pass rates |
| `router/large-context` | Largest eligible context window, without falling back to a smaller window on retry |
| `router/balanced` | Fixed mix of speed, latency, quality, reliability and memory |
| `router/efficient` | Lowest reported system memory use at benchmark time |
| `router/available` | Idle router slot only. Returns 503 instead of queuing when none is free |
| `router/local-only` | Automatic selection restricted to the configured local servers |
| `router/pool/<model-id>` | Appears when two members host the same ID. Least loaded first, alternating ties |

These choices use local routes by default. Cloud policies can change auto. The router filters
by the client's permissions, availability, requested output limit, images,
tools and reasoning. Unknown tool support preserves previous Pi behavior.
The advertised context is the smallest eligible window except for
large-context. The router does not tokenize prompts. Re-open /model after
changing servers or models, especially if the new context is smaller.
For a missing speed measurement, the router uses load and discovery latency.
Speed and first-token latency use exponential smoothing per route and model.
The latest observation gets 35% weight. Up to 3,000 requests from the
last 24 hours are considered. Client disconnects do not count as errors.

### Task-aware routing

Select `router/task` in Pi or send `"model": "task"` to Chat Completions.
This built-in alias uses only currently loaded local members of
`routing.json`. It never loads an unloaded model or contacts a cloud
provider for classification. Selecting it leaves `auto`, explicit model
IDs and existing strategies unchanged.

The router applies local rules to the latest user message (up to 8,192
characters). An image anywhere in the forwarded context requires vision.
The classifier ignores system instructions, tool descriptions and earlier
text. Short or ambiguous prompts can be misclassified. Select an explicit
model when the destination matters.

| Task | Automatic selection |
| --- | --- |
| Coding | Coding benchmark, then configured coding servers when unmeasured |
| Reasoning | Reasoning benchmark, then reasoning capability when unmeasured |
| Translation | General quality score unless a translation member is preferred |
| Vision | Vision-capable members ranked by quality |
| Simple questions | First-token latency, using estimated duration when latency is unknown |
| General | Local mean benchmark score or configured cloud quality preference |

Ties favor lower load and then member order. The router returns the
category in `X-Router-Task`. **Benchmarks → Routing decisions** shows
the category and selection reason. Prompt text is not stored there.

For custom routing, choose **Virtual Models → Create model → Task-aware**.
Add members and optionally select one preference for each task. Only
eligible members can be preferred. Group permissions, output limits, paid
cloud settings, budgets, exclusions and fallback rules still apply. A
custom group with authorized cloud members can send conversation history
to a provider for inference. Use local members only for private groups.

Use **Virtual Models → Test task routing** for the local alias or **Test
routing** on a saved group. Enter a sample message and choose a key.
Select Vision to simulate an image. Previews send sample text to the
router in a POST body and perform no inference or model loading.

### Benchmarks and adaptive routing

Open **Benchmarks** in the dashboard. Passive learning starts immediately.
No synthetic prompts run until you start a test or enable scheduling.
Use a fresh edit code from `~/router/routes unlock` on the router host for
actions. On DietPi use `ssh dietpi '~/router/routes unlock'`.

- **Run benchmark** checks the currently loaded model on one automatic
  local route. **Settings** can repeat this every 1–720 hours on selected
  routes. Zero disables the schedule. The router checks once a minute.
  Missed or busy servers wait until the next interval. Scheduled runs
  never request a model change.
- A run sends four bounded Chat Completions requests. It measures
  generation, Python expression evaluation, arithmetic reasoning and
  structured tool arguments. No generated code or tool call executes.
  The percentages summarize up to five completed probes. These small
  tests provide signals for routing, not general model quality scores.
- The router checks local activity and the backend idle signal before
  testing. Maya and Strata require live metrics. llama.cpp router mode
  requires readable idle slots. Missing idle information skips the run.
  Real inference interrupts a benchmark. A backend may take time to
  stop generating. A model change already submitted cannot be cancelled.
- Prompt speed needs upstream timing data. First-token latency needs a
  stream. RAM and VRAM are host readings, not per-model allocations.
  A dash indicates missing data. Compare repeated runs in the trend
  column and inspect the last 20 routing attempts under **Routing decisions**.
  The SQLite database retains benchmark history separately for 30 days.
  The dashboard reads up to 500 runs. Prompt text and answers are not stored.
- Set relative weights under **Settings**. Exclusions use exact
  `route/upstream-model` IDs and apply to virtual models. Direct routes,
  explicit catalog selections and presets keep their own access controls.
- **Let auto switch models when faster** is off by default. To measure
  loading time, first permit loading in **Library → Automation**, then
  choose **Load & benchmark** on an unloaded variant. This can replace
  a model and leaves the tested model loaded. For automatic switching
  the router also requires a successful timed load of that variant,
  a measured online alternative, compatible permissions, context and
  capabilities, and a lower estimated total time. The estimate adds
  load time, first-token delay and output tokens divided by generation
  speed. It uses the requested output limit, or 512 tokens if omitted.
  Actual output length can differ. Pins and memory limits still apply.
  Grant automatic switching on only one router managing a given server.

### Adjust the defaults

Edit routing.json. The service reads it on each API request.

- members lists eligible physical route IDs. Only literal private IPv4
  addresses and loopback addresses participate. Hostnames and cloud endpoints
  are excluded. A new route needs explicit inclusion. Use unique route
  names distinct from the virtual names and pool. Physical IDs take priority.
- coding is the ordered list for coding. It breaks ties between
  coding scores and sets the order before benchmarks exist. Update it after renaming routes.
- fallback enables a second eligible destination on connection failure
  before connecting, a full or expired queue, or upstream 429, 502, 503 or
  504 before downstream headers are sent. There is at most one attempt per
  candidate. No replay after streaming starts. A server may have received
  the request before returning an error. Set fallback to false to prevent
  retries. Offline servers are excluded during initial selection either way.
- concurrency is the maximum active inferences per upstream origin (2).
  queue is the number of waiting requests per origin (8), and waitMs is the
  maximum wait per candidate (30000). These limits also cover direct calls.
  A full queue or expired wait returns 429 when there is no alternative.
  Discovery and health checks do not consume inference slots.

### Client API keys

Open **Clients → API keys** in the dashboard. The list includes keys with
no usage. Select **Generate key**, enter a unique client name, and choose
one or more routes. Leave the model field empty to follow model changes,
or enter the exact upstream model ID without the route prefix. Use zero
for unlimited requests per minute. **Configure** changes access without
changing the key. **Rotate** replaces it and **Revoke** disables it.

All changes require a ten-minute edit code. Run `~/router/routes unlock`
on the router host (for example `ssh dietpi '~/router/routes unlock'`).
Copy a newly generated key into Pi's `providers.router.apiKey` in
`~/.pi/agent/models.json` before closing the dialog. Restart Pi to reload
its configuration. The dashboard never lists key values. Anyone with
dashboard access can see client names, scopes and limits. On a plain HTTP
LAN, use a trusted network or an SSH tunnel to protect the edit code and
new key in transit.

The original Pi key remains the primary key with access to every route.
Create a separate key for each additional client. For example, these
commands show the lifecycle of a client named laptop:

```sh
~/router/keys add laptop ryzen,maya 60
~/router/keys list
~/router/keys edit laptop ryzen/qwen3.8-flash-next-iq3_xxs 30
~/router/keys rotate laptop
~/router/keys revoke laptop
```

Add and rotate print a new random bearer key once. Copy it into that
client. Only its digest, name, permissions and rate limit are kept in
.clients.json. Changes take effect without restarting. Revocation stops
new requests and is rechecked on queue release. Already forwarded calls
are allowed to finish. A grant names a route and binds its current URL.
A route grant follows loaded-model changes. Append /model-id for an exact
model restriction. Re-run edit after a route rename or URL change.
Virtual discovery and fallback use only the permitted destinations.
The health API requires the primary key.

The optional last number limits inference requests per client in
60-second windows. Omit it on add or use 0 for unlimited. On edit,
omitting it retains the current limit. Counters reset on service restart.
The dashboard Clients tab and `~/router/routes stats` show per-client
usage. One client call produces one history row with the final destination
and attempt count. Historical requests made before this update appear
under primary. Reusing a client name combines its history.


## Custom virtual models

Open **Virtual Models → Create model**. Choose an ID such as `my-coder`,
add members and put them in order using the arrows or drag and drop.
Select the API keys that may use this group. Run `~/router/routes unlock`
on the router host and enter the edit code to save. The dashboard can
also duplicate, disable, edit or delete groups. To change the ID,
duplicate the group and retire the old one.

- **Follow route** uses whatever is loaded on a dynamic server, or the
  configured model of a fixed route.
- **Pin** entries show the exact loaded model as `server / model`. The
  member becomes unavailable if the server switches models.
- **Library** entries select a specific installed model and variant on a
  server with automation enabled. Enable **Load library models** to start
  unloaded members. Server replacement, pinned model and memory rules
  still apply. The group setting is independent of benchmark-based cold
  selection for `auto`.
- **Cloud** entries come from published providers. The selected key
  must already have automatic access to each cloud model under **Policies**.
  Adding a cloud member can send conversation history and tool output to
  the provider. Paid models need **Allow paid cloud**. The optional price
  limit applies to each of the input and output rates per million tokens.
  A zero cap excludes paid models. Global and key budgets still apply.

The group key list is an additional restriction. It grants no underlying
model access. Rotating a client key removes its group access until you
select the new key and save. Minimum context is a capacity requirement,
not a prompt token count. Required capabilities are checked even when an
individual request does not use them. Existing benchmark exclusions apply.

| Strategy | Selection |
| --- | --- |
| Priority | First eligible member in the configured order |
| Task-aware | Detect the task and prefer its configured member, then use task-specific ranking |
| Fastest | Lowest estimated duration using token speed, first-token latency and known load time |
| Cheapest | Lowest estimated request cost, with local inference counted as zero |
| Best quality | Highest mean local benchmark pass rate or configured cloud quality preference |
| Round robin | Rotate through eligible members, resetting on edits or restart |
| Least busy | Fewest active and queued requests at the upstream origin |
| Random | Shuffle eligible members for this request |

Member order breaks ties. Measured candidates rank ahead of unknowns.
**Allow fallback** permits safe retries when global routing also allows
them. Cloud rejection retries also require the setting in **Cloud settings**.
Explicit member order never overrides permissions, price limits or
availability.

Use **Test routing** to preview selection for a key, optionally requiring
tools, vision, reasoning or an output limit. This checks inventory and
uses the sample message when provided. It does not run inference, switch
models, reserve money or advance round robin. Availability, queue load,
request size and random ordering can change the live result.

Groups are stored in the router host's `router.sqlite`. No service restart
is required. Refresh Pi's model list and select `router/my-coder`.
OpenAI-compatible clients send `"model": "my-coder"` to
`POST /v1/chat/completions`. Discovery advertises an enabled group only
when the key has an eligible member. It reports conservative context and
output limits across eligible members. Groups contain concrete models or
server routes only, so they cannot refer to other groups.

## Dashboard and history

Open [the local dashboard](http://127.0.0.1:8787/) on the router Mac.
It displays live requests, server availability, model capabilities, a
performance chart, per-model aggregates and the last 50 requests. Select
1 hour, 24 hours, 7 days or 30 days. Use the chart menu to switch between
request volume, errors, speed, first-token latency and output tokens.
Request data refreshes every two seconds and servers every 15 seconds
while the page is visible. Test probes the selected server without
generating text. If upstream model metadata or matching /props supplies
hardware.gpu_percent, vram_percent or ram_percent, those are shown too.
Used and total byte pairs such as vram_used_bytes and vram_total_bytes
are supported. The dashboard does not install agents on remote machines.

By default only local applications and users can view metrics and server URLs.
For direct LAN access set ROUTER_LAN_HOST to the server IPv4 address and
ROUTER_DASHBOARD_PASSWORD to a separate random password in .env. Restart
the router. Clients on the same /24 can open http://<LAN-IP>:8787/ as
`router` with that password. To allow anyone on that /24 to view the dashboard,
remove ROUTER_DASHBOARD_PASSWORD and set ROUTER_DASHBOARD_ALLOW_LAN=1
in .env, then restart. To include a VPN subnet, set
`ROUTER_DASHBOARD_VPN_SUBNET=10.0.0.0/24` in .env. This optional setting
accepts one additional IPv4 /24. VPN clients use the same LAN URL and
login settings. Changes still require an edit code.
Use only on trusted networks. HTTP sends
credentials and edit codes without encryption. Loopback access is unchanged.
Do not expose dashboard paths through a proxy. Restrict any reverse proxy
to the authenticated /v1 API. Upstream keys are never sent back to the UI.
For Add route, Edit or Remove, run `~/router/routes unlock` and enter the
code in the form. It expires in ten minutes or when replaced by a new code.
Keep it private. Changing an upstream address requires re-entering the key.

```sh
~/router/routes stats
~/router/routes stats 1h
~/router/routes stats 7d
~/router/routes stats 30d --json
```

The CLI reads router.sqlite directly and works while the router is stopped.
The dashboard also shows in-flight requests held in the service's memory.
Statistics start at installation and cover inference requests matched
to a configured route. They exclude authentication failures, unknown
routes and discovery probes. History expires after 30 days with cleanup
at startup and hourly during use. SQLite stores start times, route and
model IDs, status, timings, input and output token counts and speed.
It does not store prompts, responses, keys or client addresses.

First token measures elapsed time from routing through the first generated
text, reasoning or tool call in a streamed reply. It includes discovery.
Speed uses upstream generation timing when available, otherwise a stream
estimate from the first and last content events and reported output count.
Only available successful samples contribute to average first-token time
and speed. Counts are based on reported usage and can be partial.
For streaming, enable stream_options.include_usage when supported.
A dash indicates missing data. Non-streaming replies do not have a
first-token time. A client disconnect is recorded as 499 and a broken
upstream stream as 502. Raw forwarding continues even if a response
exceeds the statistics parser's 1 MiB JSON or single-event buffer.

## Health and macOS background service

After configuring .env and routes.json, stop any manual instance before
running `~/router/service install`. This creates a per-user LaunchAgent
at ~/Library/LaunchAgents/local.llm-router.plist. It runs at login and
relaunches after an unexpected exit. Keep the project directory and Node
executable in place. To move them, uninstall first and install again afterward.

| Command | Purpose |
| --- | --- |
| `~/router/service status` | Check launchd, the authenticated router and online count |
| `~/router/routes status` | Probe configured servers directly, even if the router is stopped |
| `~/router/routes status --json` | Print machine-readable results, exit 1 if any route is unhealthy |
| `~/router/service logs` | Show the last 60 lines of router.log |
| `~/router/service restart` | Reload the service after code or startup setting changes |
| `~/router/service stop` | Stop until next login or manual start |
| `~/router/service start` | Start the installed agent |
| `~/router/service uninstall` | Stop and remove login startup, keeping configuration and logs |

The agent probes /v1/models on startup and every 60 seconds. It logs changes
in status, model and context, without prompt bodies or keys. Each check has
a two-second deadline. Latency measures discovery. ONLINE confirms model
listing and selection only. An upstream can still fail an inference request.
AUTH FAILED means HTTP 401 or 403. OFFLINE includes a connection error code.
LOADING requires an explicit loading flag. NO MODEL and MULTIPLE mean an
automatic route cannot select one model. Missing context is shown as a dash.

Authenticated GET /health returns router uptime and a fresh routes array.
HTTP 200 means the router responded. Check individual route statuses for
upstream outages. The CLI uses .env plus shell overrides, while the agent
reads .env on launch. Use `node --env-file=.env router.mjs --monitor` for
equivalent foreground monitoring without launchd.

Run `node check-dashboard.mjs` for the optional isolated Chrome test with
Playwright available. It uses disposable mock data.

## Manage routes

Run `~/router/routes` for the interactive menu. From the router directory
you can also go straight to an action:

```sh
./routes list
./routes status
./routes add laptop
./routes edit maya
./routes remove laptop
```

Enter a host and port such as `192.168.1.25:8080` or a full URL including
HTTPS if available. The CLI adds /v1 when needed. Type the upstream key
at the hidden prompt. Choose **auto** to follow a single loaded chat model
or enter a fixed model ID. Press Enter to accept a default or Ctrl+C to
cancel. Changing the server URL requires entering the key again.

The CLI updates routes.json and .env. Removing a route deletes its key
from .env if no other route uses that variable. If Pi has a local router
provider for the same port, the CLI updates its model list too. Open
`/model` to refresh Pi. A running router picks up CLI changes on the next
request. Use the CLI for upstream key changes. Changes to the router's own
key, host or port require a restart.

## Model capabilities and overrides

Run `~/router/routes status` for context, output limit, vision, thinking
and tools. A question mark means the upstream supplied insufficient
information. Use `~/router/routes status --json` for the template controls,
sampling defaults and overrides. The router uses the model list and, on
automatic routes with a direct /v1 endpoint, a best-effort /props request
with a 900 ms timeout. It only uses properties with a matching model alias.
The one-minute health monitor checks the model list alone.

The live Pi extension enables image input and thinking when detected.
It omits tool definitions for models marked tools=false. Unknown tool
support preserves Pi's normal request. Template inspection is a hint,
not a guarantee that an upstream implements a feature. The router
does not publish the template text or send calibration prompts.

To customize just one model on one server, run

```sh
~/router/routes profile maya
~/router/routes profile ryzen qwen3.8-flash-next-iq3_xxs
```

The first command suggests the loaded ID. The second works even when
the server is offline. Press Enter to keep a setting or enter auto to
clear it. Open /model to refresh Pi. Profiles are stored in routes.json
under each route's profiles object, keyed by exact upstream ID. A model
swap never applies the former model's profile to a different ID.

Profile controls include vision, tools, reasoning, thinking format,
preserve_thinking, context and output limits, temperature and top_p.
Use chat-template for enable_thinking inside chat_template_kwargs or
qwen for a top-level enable_thinking switch. The output limit is capped
at the context size and any advertised upstream output limit. Temperature
and top_p are passed by Pi only when explicitly configured. Server defaults
are informational. Other OpenAI clients decide how to use the metadata.
The live extension reads these settings from /v1/models. Existing static
Pi entries do not automatically acquire capabilities.

## Configure the router

Use Node.js 24.2+ with no dependencies. From this directory, run once in a new setup:

```sh
cp -n routes.example.json routes.json
cp -n .env.example .env
chmod 600 .env
openssl rand -hex 32
```

Paste the generated value into ROUTER_API_KEY in .env. Set LLAMA_A_KEY and
LLAMA_B_KEY to the respective servers' existing bearer keys. Keep .env private.
Use a different key for each server. Environment variables already set in
the shell take precedence at startup. Live route reloads use keys from .env.

Edit routes.json to replace the example IPs and ports. Each baseUrl ends in /v1.
The id is the public name Pi uses. The model is the exact ID returned by that
server's authenticated GET /v1/models. For example, start the two llama.cpp
servers with `--alias coder` and `--alias assistant` respectively. Set contextWindow
and maxTokens to match the actual deployment. Choose tool-capable models and
chat templates for Pi's coding tools.

```sh
node --env-file=.env router.mjs
```

By default the router listens on 127.0.0.1:8787. To serve other machines, use
a TLS reverse proxy or a private tunnel. ROUTER_HOST and ROUTER_PORT change
the bind address and port. Set ROUTER_LAN_HOST to a specific LAN IP to
add a second listener on the same port while retaining the default loopback
listener for the dashboard and CLI. Plain HTTP exposes keys and prompts to anyone
who can observe that connection, including on the upstream LAN links.
Restrict access to trusted clients. Anyone with the primary router key can use all
configured models, including any paid routes.

## Follow model swaps on one server

For a server that loads one chat model at a time, replace the fixed model
field with followLoaded and give the server a stable ID. For example:

```json
{
  "id": "ryzen",
  "baseUrl": "http://192.168.1.70:8080/v1",
  "followLoaded": true,
  "keyEnv": "RYZEN_KEY",
  "contextWindow": 131072,
  "maxTokens": 32000
}
```

Set RYZEN_KEY in .env. Choose router/ryzen/<model> in Pi. The router checks the
upstream /v1/models before each request and each listing. Changing models
on the server needs no router restart. GET /v1/models returns the stable
route name in route, the current upstream_model and context_length.
The advertised ID is <route>/<upstream_model>. Clients can still send a
short alias to follow swaps automatically. A request using an old full ID
returns HTTP 409 after a swap, so select the new ID with /model. Your local Pi
sync-models extension shows the current name with /model-loaded.

The router uses loaded=true or status.value="loaded" when provided.
Without status flags it requires a single chat candidate. If discovery
fails or the choice is ambiguous, the alias disappears from discovery
and requests return 503. Use fixed routes for simultaneous models.
A short alias can send an ongoing conversation to the next model on that
server. The live Pi extension uses the advertised context size and the
route's configured output limit, capped at the context size.

## Live Pi model names

The local Pi profile already has router-models.ts installed. To enable it in
a different profile, copy router-models.ts into ~/.pi/agent/extensions/ and
set providers.router.models to [] in ~/.pi/agent/models.json. Keep baseUrl,
api, and apiKey. Use a literal key or $ROUTER_API_KEY. Restart Pi. Run
`pi --list-models router` or open /model to see the current models.
The extension discovers the list at startup and on refresh, so the route
CLI leaves this provider's static list empty. Fixed routes keep their IDs.

### Remembering the last interactive model

The Pi extension stores the provider and model ID from interactive selections
in `router-last-model.json` in the Pi agent directory. No API key is saved
there. On a fresh interactive startup, it restores that choice if it is
available and in scope, including cloud and virtual models. Explicit model,
provider, scope and session arguments take priority. Print, JSON and RPC
runs do not use or change the preference.

If the saved choice disappears, Pi uses a sole loaded router model or
asks which loaded model to use. It ignores duplicate catalog entries.
An automatic fallback leaves the saved choice intact. Delete the preference
file to forget the saved selection. If you also use `sync-models.ts`, keep
its manual commands but disable its automatic startup switch.

## Connect Pi with a static list

In a second terminal set ROUTER_API_KEY to the same generated secret.
Only this key belongs on Pi machines. For zsh:

```sh
read -rs 'ROUTER_API_KEY?Router key: '
export ROUTER_API_KEY
curl -sS -H "Authorization: Bearer $ROUTER_API_KEY" http://127.0.0.1:8787/v1/models
node --env-file=.env router.mjs pi > pi-models.json
```

For remote Pi clients append the client-facing URL before redirection, for
example `node router.mjs pi https://router.example.org/v1 > pi-models.json`.

Merge the generated providers.router entry into ~/.pi/agent/models.json.
If the file does not exist, create its directory and copy pi-models.json there
as models.json. The file references $ROUTER_API_KEY by name. Export it in
each Pi session. Open /model or run:

```sh
pi --provider router --model local-code
```

For manual edits to routes.json, regenerate the Pi entry when the
advertised models or limits change. Pi uses the generated list, so adding
an upstream does not require adding a provider.

## Optional cloud providers and spending limits

The default configuration is local only. Neither startup, model listing,
health checks nor benchmarks contact managed cloud providers. Pi continues
to use the same router API key. Only the router stores provider credentials.
On DietPi open the dashboard and get the ten-minute edit code with
`ssh dietpi '~/router/routes unlock'`. For sensitive actions prefer an
SSH tunnel, since plain HTTP exposes keys and codes to network observers.

1. In **Providers → Add provider**, choose an API, enter a short provider ID
   and its API key, then enable that connection. Each provider ID has one
   fixed endpoint. To change it, create a new provider and grant access again.
2. **Discover models** sends an authenticated model list request even when
   inference is disabled. Filter by any parts of the name or ID, in any
   order, and sort by name, input price, output price or context size.
   Prices are USD per million tokens. A dash means the rate is unknown.
   Parameter counts marked “from name” come from labels such as 35B.
   Press Enter to open the first match or choose a row to review it.
   **Back to results** keeps your filter. You can also use **Add model**.
   Publish only Chat Completions models. Check context, max output, tool,
   image and reasoning support and both USD prices per million tokens.
   For free models, enter 0 for both rates. Blank fields mean unknown
   prices and must be filled before saving. Rates only affect router
   estimates and limits. They do not change provider billing.
   Confirm any prefilled rates. **Free only** filters to zero-price
   catalog entries without known request, image or reasoning fees.
3. In **Cloud settings**, set daily and monthly limits and enable cloud
   inference. Choose an optional reference model for local savings.
4. In **Policies**, select the primary key or a named client, check the exact
   published IDs it can use and choose a policy. Start with **Explicit cloud
   models only**. All clients, including primary, start without access.
   Rotating or revoking a named client invalidates its cloud authorization.
   Removing a model or provider clears the corresponding permissions.
5. Refresh `/model` in Pi. A model published as `openai/<model-id>` is
   selected as `router/openai/<model-id>`. Upstream IDs can include slashes.
   No Codex installation or subscription login is used.

The service uses OpenAI-compatible Chat Completions over HTTPS. Custom
endpoints must include their API prefix. Plain HTTP is accepted only on
loopback. Compatibility varies by model and provider. See the provider
references for [OpenAI](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/),
[Anthropic](https://platform.claude.com/docs/en/api/openai-sdk),
[Google](https://ai.google.dev/gemini-api/docs/openai),
[OpenRouter](https://openrouter.ai/docs/api/reference/overview),
[DeepSeek](https://api-docs.deepseek.com/) and
[Groq](https://console.groq.com/docs/openai). The Anthropic connection
uses its compatibility layer rather than native Messages features.
Provider HTTP errors are redacted. Cloud routes accept one completion per
request. The router requests token usage in streams.

### Routing privacy

A cloud request can send the full conversation, including past local
messages, files and tool results. Use a separate router key for each app
and a fresh conversation when switching trust boundaries. Automatic
access requires checking the confirmation box in **Policies**. It enables
the eligible aliases below and sets the selected policy for `router/auto`.
An explicit model request stays on its chosen provider. Other local
strategies, including `router/local-only`, never select cloud providers.

| Alias | Selection |
| --- | --- |
| `local-first` | Try eligible local models before sending to cloud. Existing retry and fallback rules apply. |
| `quality-first` | Compare the configured cloud preference (0–100) with the local weighted score. |
| `cheapest` | Count local inference as zero and sort cloud options by estimated input and output cost. |
| `cloud-only` | Use only permitted cloud models, starting with the lowest estimated cost. |
| `free` | Select a verified free cloud model by quality preference, then context size. |
| `free-first` | Prefer verified free cloud models, then eligible local models. |
| `local-then-free` | Prefer local models, then verified free cloud models. |

To use the free aliases in Pi, publish a verified free model and grant it
to the Pi key under **Policies** with automatic routing enabled. Pick
`router/free`, `router/free-first` or `router/local-then-free` in Pi. These
three aliases exclude paid candidates even if the key can use them.
To keep an entire key free of paid cloud models, grant only free IDs
and set its daily limit to zero. Choosing a policy for `auto` leaves
other granted aliases and explicit models available.

The cost comparison approximates input as JSON bytes divided by four and
uses the output limit or 512 tokens. If a budget rejects the selected model the
router returns HTTP 402. Inference stays local unless a compatible provider,
published model and client permission are all enabled.

Existing external routes in routes.json need migration to **Providers**
so they cannot bypass permissions or budgets. Use private IPv4 literals
or loopback for ordinary LAN routes. The running service marks other hosts
as **USE PROVIDERS**. The separate CLI route status command probes its
configured routes directly. Keep credentials and client permissions for
each router installation separate. The private .cloud.json file contains
credentials in plaintext, uses mode 0600 and is excluded from Git.
Anyone who can view the dashboard can see provider names, policies and
cost figures. Edit codes are required for changes and discovery.

### Catalog refresh, prices and cooldowns

While cloud inference is enabled, the router checks enabled providers with
published models at startup and every 15 minutes. Checks fetch model lists
without prompts. **Discover models** forces a refresh. Failed checks retry
after one minute. **Providers** shows check times, catalog errors, price
changes, the last HTTP status from inference and cooldowns. Refreshing
never publishes new models or changes client permissions.

Positive catalog rates update paid estimates and reservations in memory.
When no prices are available, paid models use their saved or last known
rates. **Review prices** lets you save a new baseline. A saved zero-price
model needs a recent, successful catalog check with both rates zero.
Missing, unknown or newly paid entries stop routing, including explicit
requests. Review and save the paid rates to authorize a switch. A paid
model that drops to zero also needs confirmation before joining free
routes. For OpenRouter the router additionally sets [provider price
limits](https://openrouter.ai/docs/guides/routing/provider-selection)
to zero for free requests. Catalog checks cannot guarantee a third
party's final invoice or detect every optional fee.

HTTP 429 pauses that model for the provider's Retry-After interval
(up to 24 hours, default one minute). HTTP 404 pauses it for 15 minutes
and server errors for 30 seconds. State resets on restart. Other eligible
models remain available. **Cloud settings → Retry automatic routes after
cloud rejection** is off by default. When enabled with fallback allowed,
an automatic request can try the next candidate after HTTP 404, HTTP 429
or connection failure before dispatch. Explicit requests, ambiguous server
errors and started streams are never replayed.

### Reading Costs

Budgets use UTC calendar days and months. Blank means unlimited, zero
blocks paid usage. The global and per-client limits both apply. SQLite
reserves the configured input context and maximum requested output at
the configured rates in one transaction before dispatch. A small prompt
can still exceed a tight limit. Reported usage replaces that reservation.
Missing usage or an interrupted stream keeps the reservation as
**unconfirmed**. A process crash can leave a **reserved** row. Known
rejections such as invalid credentials release the hold. Charges are
tracked per router installation and client name, including after rotation.

These are estimates based on input and output token rates. Special fees,
caching discounts, provider pricing tiers, taxes and other API activity
can change the invoice. Set provider-side limits as well. **Costs** shows
today, month to date, a 30-day chart, monthly model and client summaries,
and the last 50 charges. The ledger persists in router.sqlite. Local
savings estimate the price of successful local traffic with reported
usage at the selected reference rates over retained monthly history.

## Scope and tests

GET /v1/models lists available model IDs with context_length. It queries each
upstream model list in parallel with a two-second timeout and falls back to
the route's contextWindow if no valid size is available. An alias can still
appear when its server is offline. Pi's generated configuration uses the
static contextWindow, so keep that value aligned with the server.
POST /v1/chat/completions, /v1/responses, /v1/completions and /v1/embeddings
accept JSON up to 16 MiB. The upstream must implement the selected endpoint.
The router does not translate protocols, forward query parameters or relay
custom client headers. Local upstream error bodies pass through. The upstream
socket has a five-minute inactivity timeout.

Run `node --test` or `TEST_PI=1 node --test` with Pi installed for the
additional CLI test. Tests use loopback mock servers and dummy keys.
