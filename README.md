# Q-Proxy

OpenAI-compatible fallback router across the configured providers.

## Reasoning configuration

Reasoning is configured through reusable **reasoning schemas**, not vendor/model names. A model hop can select a `reasoningSchema` and store the current values under `reasoning`.

A schema describes the actual request interface, for example:

- `chat_template_kwargs` fields such as `enable_thinking`
- top-level fields such as `reasoning_effort`
- arbitrary JSON through the raw chat-template/top-level schemas

The Admin editor reads these schemas and generates only the controls that the selected schema exposes. If no schema is selected, Q-Proxy sends no reasoning override and leaves the provider/model default alone.

Schemas can also contain optional model-match rules. Those are data in `reasoning-schemas.json`, not hard-coded vendor checks in `server.js`. This lets a new model automatically inherit a schema when its model identifier matches a rule, while an explicit model assignment can still override it.

## Adding a new reasoning interface

Add a new entry to `reasoning-schemas.json` with a unique ID, a request transport (`chat_template_kwargs` or `top_level`), and the fields you want exposed in the Admin editor. Use the raw schemas when a new model has parameters you do not want to turn into structured controls yet.

## Provider credits / quotas

Credit tracking is provider-agnostic. `PROVIDER_QUOTAS_JSON` can optionally define soft daily/monthly token limits for any provider when you actually know such a quota exists. The proxy never invents a provider balance. OpenRouter's request rotation remains a separate Q-Proxy-side 50/day/key counter.

## OpenRouter and Literouter keys

Both are configured as `OPENROUTER_KEY_1`, `OPENROUTER_KEY_2`, ... and `LITEROUTER_KEY_1`, `LITEROUTER_KEY_2`, ... — add as many as you have; there's no fixed cap, and the numbers don't need to be contiguous. Each list is scanned from the environment at boot and rotated independently.

The two providers' quotas work differently, so they're tracked differently:

- **OpenRouter** gives one blanket 50-requests/day budget per key, covering every model. Q-Proxy drains key 1 fully before moving to key 2, resetting daily. This counter now survives a restart via GitHub sync (see Persistence, below) — it isn't synced with OpenRouter's own dashboard, so it can still drift if you burn quota some other way (testing a key directly, say), but a Render restart alone no longer resets it to 0.
- **Literouter** gives each free model its *own* separate daily budget per key (e.g. `claude-haiku-4.5-cheap:free` might cap at 5/day while `qwen3.5:free` caps at 30/day on the exact same key). So Q-Proxy tracks usage per **(key, model)** pair, not per key alone — draining a key's `claude-haiku-4.5-cheap` allowance has no effect on that same key's `qwen3.5` allowance. Set `dailyCap` on a Literouter hop in `models.json` to the number Literouter's dashboard shows for that model; leave it unset if Literouter lists it as unlimited (then the hop just round-robins across keys with no cap tracking). When every configured key is out of quota for a given model today, that hop is skipped (not errored) and the chain falls through to its next hop, same as a TPM-budget skip. Usage shows up in `/health` (`literouter_capped_models`) and the Admin dashboard's Usage tab (per model, per key, e.g. "LITEROUTER_KEY_1: 3/5  LITEROUTER_KEY_2: 0/5"). This counter is also now persisted across restarts, same as OpenRouter's.
  - Daily reset times are baked in per provider (no env vars): **Literouter 00:00 GMT+7** (= 17:00 UTC, per docs.literouter.com/credits and its own dashboard countdown), **OpenRouter 00:00 UTC**, **Google AI Studio midnight Pacific Time** (DST-aware; RPM/TPM windows reset every minute, only RPD follows the Pacific day). The Admin panel's countdown banner shows the end time in your browser's local time zone.
  - Literouter also has a **premium credits** pool: per their docs, literally anything that isn't a `:free`-suffixed model — plain names, `:metered`, `:full-context`, `:metered:full-context` — draws from one shared pool per key instead of a per-model cap, sized by your plan (their docs: "higher plans getting more" — it's not a universal number). Q-Proxy detects this automatically from the model slug (no `:free` suffix → premium pool) rather than needing every hop tagged by hand, so it applies to models you add later too. Set `LITEROUTER_PREMIUM_DAILY_CAP` (defaults to `50`, this account's observed allowance) if a key on a different plan gets added. The actual per-request *cost* of a premium request isn't modeled yet — every request counts as 1 against the pool for now, same as the free tier's counting; real weighting (Literouter's cost calculator implies it varies by model and length) is a follow-up once there's a reliable way to pull those numbers.
  - `GET /admin/api/sync/literouter` now works the same way it does for nvidia/zai/google/openrouter — it diffs Literouter's live `/v1/models` list against what's in `models.json` and reports what's new or gone. Literouter's docs confirm this endpoint returns everything the key can reach, so the model list itself is reliable — what it still can't tell you is any of the three credit balances (free, premium, or the permanent-premium beta), so those stay Q-Proxy-side estimates.

Literouter has no request-time reasoning parameters at all (no `chat_template_kwargs`, no `extra_body`) — thinking on/off is picked via the model slug itself (e.g. a `-thinking` or `-non-reasoning` suffix on the model name), so Literouter hops should always leave `reasoningSchema` unset.

## Owner name, private models, per-user logs

- **Owner name:** the `MY_KEY` user is called **Q** in logs and lists. Set `MY_NAME` in Render's Environment to change it. It is only a label, never the key.
- **Private models:** give a model `"private": ["Q"]` (Admin → edit model → "🔒 Private to"). Only those key names, and the Admin, can list or call it; everyone else gets "model not found". No list = public, as before.
- **Logs per user:** every request line is tagged with its user. The Admin sees everything. Admin → header → **View as** shows what one user sees: their own lines only, without system lines, the raw prompt, routing details, or owner-side errors (bad provider key, quota, retired model, rejected parameter). Timeouts, rate limits, context-too-long, moderation, cut streams and "all models failed" are shown to the user.

## User dashboard (/dashboard) and display names

- Everyone with a chat key can open **`https://<your-service>/dashboard`** and sign in with **just that key**. It is the Admin's own dashboard in a read-only user mode: same tabs, cards, filters, logos and logs, but no Test / Edit / Remove, no Sync, no add-model form, and none of the owner's Usage & credits, stats, setup warnings, schemas or provider numbers. A user sees only the models their key can use (private ones are marked, and other people's names are never shown in the "private" list) and only their own log lines (the same filter as View as).
- An **account box** at the top has the base URL to copy (any OpenAI-compatible app: that URL, the key as the API key) and a **display name** field.
- **The key's id stays the identity** (`Q`, `user1`…): private-model lists and log tags use it. The display name is only a label (1-24 characters: letters, numbers, spaces and `. _ ' -`; two people can't share one). The Admin's **View as** list shows it as `Alex · Q`.
- Names are saved in **`user-names.json`** (by id, never the key) and pushed to GitHub like `models.json`, so they survive a Render restart. The file only exists once someone picks a name; a missing file is normal and not logged.
- Wrong keys on `/dashboard` are counted per IP: 5 wrong tries lock that IP out, with growing waits (the same rule as `/admin`). A saved key lives in that browser's localStorage under its own name (`qproxy-user-key`, never the admin key); Sign out removes it.
- There is one page to maintain: `/dashboard` serves `public/admin.html` with `window.QP_MODE = "user"` added.
- **Single-hop models** no longer get a "#1" box (the card already names provider and model): just a small usage line. Several hops keep `#1 → #2`. A model that is the same provider + model as another but with its own reasoning / token settings says "variant of <plain model>".

### Custom bundles (users build their own models)

- On `/dashboard`, **+ New bundle** lets a user chain up to **6 hops** (20 bundles per user) into a model of their own. Each hop is picked from models **you already configured** (any hop of a model they may use, including private ones made for them); they can only flip that hop's existing reasoning settings (a switch, an effort word, a number of the same type) and set a time limit (3-120 s). They can **not** change the provider or model slug, add request fields, or build on another user's bundle, so nothing can reach a model you did not set up. The server checks all of it again on every save.
- A bundle is stored as **references** (`model id + hop number + the few settings changed`), not as a copy, in **`user-bundles.json`** (pushed to GitHub like `models.json`; the file only exists once someone saves one). It is turned into a normal model on every request from your **current** models, so if you change a model's slug or limits the bundles follow, and a hop whose model you removed simply drops out (a bundle with no hops left is shown as "broken" so its owner can fix or delete it).
- Only the owner of a bundle can see, list (`/v1/models`) or call it. A user's own bundle wins over a public model of the same name for that user; new bundles can't take the name of an existing model. A user can save at most 60 times an hour.
- **Admin → User activity:** every user's bundles (hops, the settings they changed, a "broken" warning, a **View as** button) next to a history of what each one created, changed or deleted, with the changed settings in the line. Pick one or more user chips to follow only them (none picked = everyone); the choice is remembered in the browser. The same data is at `GET /admin/api/user-bundles` (admin key). It keeps the last 500 changes. Display-name changes are not part of this history.
- **Admin → Logs → "Lines from":** one chip per user plus **System** (boot, GitHub sync and admin lines that belong to no user). Click a chip to hide or show that user's lines; **All** shows everything again. This only filters what the Admin shows (and is remembered); it changes nothing for the users. "View as <user>" still shows exactly what that user sees.

## Admin look: logo and provider badges

- The Admin has the Q-Proxy mark (header, login screen, browser tab) and a small letter badge for each provider (tabs, group headers, model cards, hop chips).
- **Your own provider logos (optional):** save a file as `public/logos/<provider>.svg` (or `.png` / `.webp`) — for example `groq.svg`, `nvidia.svg` — and the Admin shows it instead of that provider's letter badge. The name is the provider id: `nvidia`, `zai`, `google`, `openrouter`, `literouter`, `meganova`, `groq`, `amd`, `deepseek`. Delete the file to go back to the badge. Only files named like that are served.
- **Provider + model maker in one icon:** a model's *provider* (who serves it) and its *maker* (who built it) are often different, e.g. NVIDIA serving Z.AI's GLM. When they differ, the model's icon is split by a `/`: upper-left = provider (hover: "Provider: …"), lower-right = maker (hover: "Model by: …"). Same company, or a maker the Admin can't tell from the model name, gives the plain provider badge. The maker is read from the name (`z-ai/…`, `glm-`, `deepseek`, `gemma`/`gemini`, `gpt-`, `claude`, `nemotron`, `kimi`, `qwen`, `minimax`, `llama`, `mistral`…); logos for makers use the same folder: `chatgpt.svg` (OpenAI), `claude.svg` (Anthropic), `deepseek.svg`, `google.svg`, `zai.svg`, `nvidia.svg`, `amd.svg`. A maker with no file gets a letter.
- **View as <user>** (Admin header) now also hides every editing control and the Admin-only panels (stats, setup warnings, usage, tester, schemas, add model), so you see just the models and logs that user sees.

## CrowLLM

**Key** (Render → Environment): **`CROWLLM_API_KEY`**, from https://crowllm.com/keys (Discord sign-in, no card). Provider `crowllm`, base `https://crowllm.com/v1`, new models get the suffix `-cr`, and it is in the Model tester and the Sync panel (`GET /v1/models` needs no key). Model ids ending `:free` bill $0, but CrowLLM's own author says about 14 `:free` ids still bill credit, so check https://crowllm.com/api/pricing before relying on one. No per-minute or per-day limits are published, so leave rpm/rpd blank. Facts come from CrowLLM's integration pull requests, not a docs page; not tested against the live service.

## Model info for clients (OpenCode and friends)

A models.json entry can carry `"info": { "context": 200000, "maxOutput": 32000, "input": ["text","image"], "output": ["text"], "tools": true, "reasoning": true }` (every field optional). Anything not set is derived from facts Q-Proxy already has (tools, reasoning, Literouter's 5,000-token context) or left out; nothing is guessed. `GET /v1/models` then includes `context_length`, `max_output_tokens`, `architecture.input_modalities` and `supported_parameters`, and `GET /opencode.json` (same auth) returns a paste-ready OpenCode `provider` block so the picker shows "200K context · Text, Image, Tools".

## Groq and AMD

**Keys** (Render → Environment, one each): **`GROQ_API_KEY`** (the name Groq's docs use) and **`RADEON_API_KEY`** (the name AMD's docs use; `AMD_API_KEY` works too, and `RADEON_API_KEY` wins if both are set). Providers: `groq` (base `https://api.groq.com/openai/v1`) and `amd` (base `https://developer.amd.com.cn/radeon/api/v1`). In the Admin they appear as Groq and AMD, new models get the suffixes `-gq` / `-amd`, and both are in the Model tester and the Sync panel (live list + "no longer listed" warnings; no free/paid grouping yet).

**Groq** (Groq's docs, read 2026-10-18). Its docs say `messages[].name` gets an HTTP 400, so Q-Proxy removes it for Groq hops only (the other fields Groq rejects - logprobs, logit_bias, top_logprobs, n other than 1 - are never forwarded by this proxy anyway). Model ids are written the way Groq writes them (`openai/gpt-oss-120b`, `llama-3.3-70b-versatile`). Limits apply per *organization*, so a second key from the same org adds no quota; Groq's table says it shows Developer-plan limits, so no free-plan numbers are stored here.

**AMD Radeon API** (AMD's docs at amd-aim.github.io/radeon-cloud-docs, read 2026-10-18):
- Bearer key. Model ids have **no prefix**: `DeepSeek-V4-Flash` and `DeepSeek-V4-Flash-Vision-Exp` are the two the docs quote exactly; `GET /models` is their source of truth for the rest, so use the Sync panel to see the real ids.
- Limits on the shared free API: 30 requests/min per key, 8 concurrent per key, 120/min per IP, and 20/min per account, plus a daily spend cap per account that resets at 00:00 UTC+8 (no amount stated). A 429 carries `Retry-After` (60 for per-minute limits). Q-Proxy does not enforce these; a 429 simply sends the request to the next hop.
- Reasoning: send `reasoning_effort` (top level; `low` and `medium` are accepted by every model). **`thinking` and `reasoning.enabled` get a 400**, so do not use a thinking-toggle field on an AMD hop. Unknown fields are *dropped silently*, so a 200 from "Test this config" does not prove a field was used. Thinking text comes back in `message.reasoning` (handled). Per their docs: the DeepSeek-V4 models do not think unless `reasoning_effort` is sent; Qwen3.8 and GLM-5.3-Flash think by default; MiMo-V2.6-Flash needs `none` to switch thinking off; MiniCPM5-2B has no `reasoning_effort`.

## Per-model key rotation (Literouter, Google AI Studio)

When a hop has more than one key configured and an actual limit to track, each **model** — not each provider — keeps its own key until that key specifically runs out for that model, then moves only that model to the next key. Other models on the same provider are unaffected and keep whatever key they're each individually on. All models revert to key 1 at the provider's own daily reset. Concretely:

- **Literouter free tier**: per-(key, model) `dailyCap`, as described above — this now has its own per-model cursor (`model -> keyIndex`) instead of one shared rotation counter, so one model draining a key no longer shifts which key a completely different model starts trying next.
- **Google AI Studio**: set `GOOGLE_KEY_1`, `GOOGLE_KEY_2`, ... (same numbered convention as OpenRouter/Literouter; the old singular `GOOGLE_API_KEY` still works untouched as key 1 if you don't add numbered keys) and set `rpm`, `tpm`, and/or `rpd` on a hop — editable in the Admin hop editor and shown as "Limits" on the model card — to whatever Google's docs list for that specific model. When a limit is hit the hop is skipped (falls through to the next hop); with several keys it moves to the next key first. Only the dimensions you actually set get checked — a hop with none of the three behaves exactly as before (unlimited, no tracking). Google's free-tier reset is midnight **Pacific Time**, which shifts between UTC-7 and UTC-8 with daylight saving — this is computed with real timezone-aware logic, not a fixed offset, so it doesn't drift across the March/November DST changes the way a naive UTC-hour trick would.
  - **What the three numbers mean (as Q-Proxy enforces them):** **RPM** = requests per minute. **TPM** = *input* tokens per minute — `max_tokens` (output) is not counted, and a single request bigger than the TPM can never pass. **RPD** = requests per day: once used up, that model is out until midnight Pacific whatever RPM/TPM say. RPM/TPM windows reset every minute. `tpmLimit` is a different, older field: a per-*request* input-size cap (skip the hop if one request is bigger), not a per-minute budget.
  - **How Google usage is shown and counted.** Google limits are per model *and* per key: each key is a life, and its used/limit (for example `0/20 rpd`) is that life's hp. Each Google model's card lists every key with its own used/limit, and the line before them says how many keys still have room for that model. Other providers share one pool across models, so they are shown differently. A request is counted when it is sent, but is given back if Google answers with a 5xx (such as the 503 "This model is currently experiencing high demand") or the request never reached Google, because those spend no quota.
  - **`provider-limits.json`** holds the hand-pasted Google AI Studio and Literouter limit tables (no API returns them). When you add a model from the Admin **Sync** panel, its RPM/TPM/RPD (Google) or `dailyCap` (Literouter `:free` models) is pre-filled from it, and `models/` prefixes are stripped from Google ids. **Refreshing the Google numbers:** Admin → *Refresh limits…* (it appears in the warning banner and next to the Google sync note). Paste the whole models table from AI Studio's *Rate limit* page, press **Preview** (nothing is saved), then **Apply**. Rows are merged — rows missing from your paste are kept — and every existing Google hop picks up the new RPM/TPM/RPD. The table is committed to GitHub like `models.json`. (Literouter's table is still refreshed by editing the file.) Google slugs in it are derived by naming convention from AI Studio's display names, so a brand-new model may need its slug added.
  - **Learning from Google's own 429s.** A Google 429 names the quota it hit and its value. If that differs from what a Google hop has saved, the value is corrected on every hop for that model and the Admin panel shows *"Google limits may be outdated — if one value was wrong, the others may be too"* with a Refresh button (it also shows when the table is older than 30 days; applying a refresh clears it). The 429 format is assumed from Google's quota errors and has not been checked against a live one — anything unrecognised is ignored, never guessed. It can only learn when a request gets past our own limits and Google rejects it.
- The Admin dashboard's model list shows a live countdown to the next reset when you're on the Literouter or Google tab specifically (server sends one absolute timestamp; the page just ticks down to it — no per-provider timezone math happens in the browser).

## Hop warnings: models that changed under you

Providers change their catalogs without notice. A model that is still configured here can be **gone**, **turned paid** (it was free) or **limits changed**, and the Admin panel shows a ⚠ on that hop, a row in the warnings list at the top, and the reason in the Sync panel's "no longer listed" rows. Three sources:

- **Provider list:** the provider's live `/models` no longer has it (or has the paid twin but not the `:free` one). Checked whenever you open a Sync panel, every 6 hours in the background, and on **Check now**. An empty or failed answer is ignored — it never flags everything. If a similar id *is* listed (e.g. `gemini-3-flash` → `gemini-3-flash-preview`) the warning says so.
- **A real request:** the provider answered "that model doesn't exist". Cleared by the next successful request.
- **The saved tables** (`provider-limits.json`): Google shows 0/0/0 for it (turned paid), a Literouter free model has no free version or isn't in the catalog any more, or this hop's numbers differ from the table (limits changed — only the hop that differs gets the ⚠).

A warning never switches a hop off; you decide. To switch one off yourself, set its `"status": "deprecated"` (the proxy then skips it, and a deprecated hop no longer shows warnings).

**Z.ai quirks.** Z.ai's `/models` list leaves out its free flash models (`glm-4.7-flash`, `glm-4.5-flash`) although they work, so for Z.ai the saved free list in `provider-limits.json` counts as "listed". And when a Z.ai model needs money it answers **HTTP 429, code 1113, "Insufficient balance or no resource package"** — that looks like a rate limit but isn't: it is treated as `QUOTA` (no retries, falls through to the next hop) and a free hop that gets it is flagged *turned paid* until a later request succeeds.

 A model that works but is deliberately missing from the provider's list (Kimi-K3 on NIM) gets `"ignoreCatalog": true` on its hop to silence the list check.

## Literouter free tier: the 5,000-token context

Literouter's `:free` models have a fixed 5,000-token context. A longer prompt is not rejected: Literouter **summarizes it to fit**, so the model answers from a condensed history instead of the whole chat (noticeable in long roleplays). The proxy can't prevent that, but it no longer happens silently: when the estimated prompt of a request to a `:free` hop is over the number in `provider-limits.json` (`literouter.freeContextTokens`), the log says `[context] literouter/<model> — prompt ≈ N tokens is over Literouter's free 5,000-token context…`. The estimate is rough (characters ÷ 4). If you'd rather skip such a hop for long chats and fall through to the next one, set `"tpmLimit"` on it (note that for Literouter it counts prompt + `max_tokens`); on a single-hop entry that means a long chat gets an error instead of a summarized answer, so it only makes sense on chains.

## Sync groups by provider

New models in the Sync panel are grouped by what they cost to you: **Literouter** Free / Premium Basic (+ one collapsed "other"); **OpenRouter** Free (open) and Paid (collapsed); **Google** *Free · generous* (500+ requests/day) and *Free · thin ice* (under 500) open, *Paid only* (AI Studio lists 0 / 0 / 0) and *Not in the saved table* (embeddings, audio, newer models) collapsed; **Z.ai** Free (the three models Z.ai's pricing page lists at $0: `glm-4.7-flash`, `glm-4.5-flash`, `glm-4.6v-flash`) and Paid. **NVIDIA NIM** has no grouping: the hosted endpoint is free and rate-limited only (paid means self-hosting under an AI Enterprise licence).

## OpenRouter: sync groups

The Admin **Sync** panel for OpenRouter splits new models into two groups from OpenRouter's own `/models` response (price per token, context length, supported parameters — nothing to hand-type): **Free** (price 0, or a `:free` id), open by default, and **Paid** (everything else, including routers whose price varies), collapsed by default. Each line shows price per million tokens, context size, `no tools` and `reasoning` where the response says so.

## Literouter: Premium Basic reference table, and what the credits actually cost

Confirmed from Literouter's own docs (docs.literouter.com/credits, checked Sep 2026):

- A `:free`-suffixed model spends **free credits** — the per-(key,model) `dailyCap` tracking above.
- Everything else — plain names, `:metered`, `:full-context`, `:metered:full-context` — spends one shared **premium credits** pool per key (`LITEROUTER_PREMIUM_DAILY_CAP`, defaults to 50 — their docs say the real allowance depends on your plan, so this isn't a universal constant). Q-Proxy detects this automatically from the model's slug — no manual tagging needed, current or future models both work.
- There's a third, **permanent premium credits** balance (private beta) that kicks in once the daily premium pool is empty — not modeled here yet.
- Premium credits reset at 00:00 GMT+7, i.e. **17:00 UTC** — baked in, nothing to configure.
- What a request actually costs is **not** just the displayed per-model multiplier: it's `model_cost × optimization_cost`, where `optimization_cost` depends on the conversation's token count (weighted by message role — system messages count 3x, conversation 2x, by default, adjustable in your Literouter account) — except for `:full-context` models, where `optimization_cost` is pinned to exactly 1 regardless of length. This isn't modeled here yet either (every premium request just counts as 1 against the pool, same as OpenRouter's flat counting) — real weighting would need to either mirror Literouter's undisclosed token-counting formula or get the real number from somewhere else, which is why it's deferred rather than approximated.
- Literouter's "Premium Basic" list — the specific models reachable through the free-plan premium pool without paying, plus their cost multiplier and whether each is content-moderated — is hand-transcribed into `LITEROUTER_KNOWN_MODELS` in `server.js` (their API doesn't expose any of this). It's used only to show info in the sync-result UI before you add a model; it isn't re-derived automatically and will drift out of date, so refresh it by hand against your account's dashboard periodically. A model *outside* this table that also isn't `:free` might be a higher paid tier (Standard/Plus/Pro/Elite/Ultimate) that a free-plan key can't actually reach at all, rather than a poolable premium model — Q-Proxy can't currently tell those two cases apart.



Save a hop's current reasoning config (schema + values) as a named preset keyed to its provider/model, then reapply it to any other hop using the same provider/model without retyping it. Presets are stored in `model-presets.json`, GitHub-synced the same way `models.json` is (see below) when `GITHUB_TOKEN`/`GITHUB_REPO` are set. Missing the file entirely is fine — Q-Proxy logs a warning and starts with none.

## Auto-detect reasoning schema

The 🧪 button in the Admin hop editor and sync panel infers a model's reasoning controls (a thinking toggle, an effort level, other think/reason fields — never temperature, top_p or limits) from an example request, so you don't hand-build a schema. What it can read:

- **Paste box (any provider):** a **JSON** request body (a curl `-d` body, or the `extra_body` dict written with JSON `true`/`false`). Python `True`/`False` and whole Python/JS SDK scripts are **not** read — a whole script says "nothing to apply", which looks the same as "this model has no controls".
- **Automatic page fetch (NVIDIA NIM only):** reads the sample code on the model's page, including Python (it converts `True`/`False`). It only sees code samples: controls that NVIDIA describes in prose (e.g. GLM-5.3's `reasoning_effort`) are invisible to it, and the page URL is built from the model id, which does not always match NVIDIA's page address (`z-ai/glm-5.3` is `build.nvidia.com/z-ai/glm-5-3`).

**Apply** writes the hop's `reasoningSchema` as `thinking-and-effort` (a toggle and/or effort, each sent only when switched on, with the wire key and placement — `chat_template_kwargs` or top level — set per hop) or `raw` (any other detected fields). Both are defined in `reasoning-schemas.json`; a hop pointing at a schema id that isn't defined there sends nothing and logs `Unknown reasoning schema`.

## Reasoning behaviour per hop (Normal view, Setup view, locks, master)

Two views of a hop's reasoning:

- **Normal view** (the default): only what exists on this hop, as small controls — a thinking ON/OFF (or *Always on*), an effort picker (or *Fixed at …*), and **Use provider default**. A model with an effort list but no thinking switch shows *Thinking: always on — no thinking switch is recorded*.
- **⚙ Setup view** (admin): the schema picker, the NVIDIA example link and paste box, the key/placement/option editors, the locks, and **▶ Run test** (one tiny real request, result shown in the box). The model card's 🧪 Test button opens this for single-hop models.

What the settings mean:

- **Use provider default.** Sends no reasoning fields, so the provider decides. Saved settings stay on the hop (greyed out) and come back when it is unticked. Hops saved before this existed behave as before.
- **Thinking: always on** and **Effort fixed at …** are facts about a model, and work **with no schema at all** (e.g. a model whose hosted endpoint shows no controls). The control is replaced by a locked label and nothing is sent for it.
- **Which effort value means OFF.** For a model with no thinking switch but an effort list that has an "off" word. That word leaves the effort list and becomes an *Enable thinking* ON/OFF switch: OFF sends the word, ON sends the effort you picked. Ignored when the hop has a real thinking switch.
- **Facts vs choices.** *Facts* (does it have thinking or effort, locks, off word, wire keys, placement, option lists, schema) belong to a provider + model and are kept once, on the standalone (single-hop) model. *Choices* (the values, thinking on/off, use default) belong to each hop. A hop inside a compound model takes its facts from the standalone model with the same provider + model when one exists (server and Admin use the same rule); **⚙ Setup** on such a hop jumps to that standalone model. Without one, the hop keeps its own facts.
- **💾 Save as preset** remembers the facts and choices for a provider + model (🔍 re-applies them).
- **The pasted example is never stored**, only what was read from it. `reasoning-vocab.json` holds the effort words providers use (researched from their docs, with links) and decides only how they are displayed; each hop sends its own exact words. No synonyms are defined until a source confirms two words mean the same.

A 200 from the tester means the provider did not reject the request, not that it acted on it.

## Custom bundles

A hop chain can be flagged `"custom": true` to group it under its own "Custom bundles" tab in the Admin dashboard, separate from its provider's tab — for hand-assembled multi-provider fallback chains you want to find quickly rather than hunting through whichever provider its first hop happens to use.

## Catalog, limits and model cards (Admin → "Catalog, limits & model cards")

- **All provider models.** One button lists, for every provider that publishes a model list, the models you already have linked and the ones you do not. Not-linked models carry their tier label (free, premium pool, generous or thin free, no tier info). Paid or unreachable ones are hidden until you tick "Also show paid / unreachable", and are labelled when shown. Providers with no live list (DeepSeek, MegaNova) show only your linked models. A provider that fails (no key, key refused) says why and does not stop the others. Reading this list changes nothing: it does not raise or clear hop warnings.
- **Edit Google / Literouter limits by hand.** A row-by-row table over the same `provider-limits.json` the Google paste-in writes. Google rows: model ids, RPM, TPM, RPD, "paid only". Literouter rows: free version, free daily cap (empty = unlimited), Premium Basic, premium cost, uncensored; plus the free context size and the Basic credit numbers. Saving updates the snapshot date, the matching existing hops (Google RPM/TPM/RPD, Literouter `:free` daily cap) and pushes both files to GitHub. An empty table is refused.
- **Model cards.** Paste a model's card (page text, its HTML, or an address on build.nvidia.com / docs.api.nvidia.com / huggingface.co) and pick the `provider/model` it belongs to. The text is kept in `model-cards.json` (pushed to GitHub like the other config files, up to 80,000 characters per card) and lines about context size, parameters, license, architecture, limits and the like are picked out verbatim and shown under that model's hop. The full text stays readable in the panel. Nothing in a card changes how requests are sent.
- **Groq "401" on Check for updates.** A 401/403 means the provider answered and refused the key. The error now says how long the key the server sent was and what it starts with (never the key itself), and what to check: the bare key in the environment variable, no quotes, no "Bearer ", no spaces or line breaks, not revoked. The server also strips surrounding quotes, whitespace and a stray "Bearer " from `GROQ_API_KEY` before using it.

## Moving around the Admin page

- **Section guide.** A side panel on the left lists every section of the page and highlights the one you are in; click one to jump to it. ‹ folds it into a small ☰ tab (remembered in this browser; on a narrow window it starts folded and slides over the page, closing after a pick).
- **Logs.** Three arrows sit in the corner of the log view: ⤓ jumps to the very latest line, ↓ and ↑ go to the next or previous section (a request when "Group by request" is on, otherwise a THINK / REPLY / PROMPT block). The newest 10 sections are open; older ones show a short faded preview instead of the whole text. Click a preview to open it, click again to go back to a preview. "Collapse all" folds everything to one line, "Expand all" opens everything.

## Persistence

Render's Free web services have **no persistent disk** — every restart (a crash, a `git push` redeploy, or Render just cycling an idle instance) boots a fresh container from the last *deployed* image. Anything the Admin panel wrote with `fs.writeFileSync` is gone at that point; the container never had it to begin with.

**Free fix: GitHub sync.** Set these two environment variables in Render and every Admin-panel save (models, reasoning schemas, presets) — plus the OpenRouter/Literouter usage counters, saved automatically every ~30s when they've changed — is committed straight to your GitHub repo, in addition to being written locally. On boot, the server pulls the latest committed copy from GitHub *before* loading local files, so a fresh container starts from your last saved state instead of whatever was baked into the last code deploy.

| Env var | Required | Notes |
|---|---|---|
| `GITHUB_TOKEN` | yes | A GitHub [fine-grained personal access token](https://github.com/settings/tokens?type=beta) scoped to just this repo, with **Contents: Read and write** permission. Free to create. |
| `GITHUB_REPO` | yes | `your-username/your-repo-name` |
| `GITHUB_BRANCH` | no | Defaults to `main` |
| `GITHUB_MODELS_PATH` | no | Defaults to `models.json` |
| `GITHUB_SCHEMAS_PATH` | no | Defaults to `reasoning-schemas.json` |
| `GITHUB_DEFAULTS_PATH` | no | Defaults to `defaults.json` (Admin → Defaults). |
| `GITHUB_USAGE_PATH` | no | Defaults to `usage-state.json`. OpenRouter/Literouter usage counters — see "OpenRouter and Literouter keys," above. |
| `LITEROUTER_PREMIUM_DAILY_CAP` | no | Defaults to `50`. The shared daily premium-credits pool size per Literouter key; depends on your plan. |

If these aren't set, Q-Proxy runs exactly as before — local-disk-only, edits lost on restart — and logs a warning on boot so that's obvious rather than something you find out the hard way. The Admin panel also shows a banner at the top of the dashboard reflecting whether sync is on.

A GitHub push failure (bad token, rate limit, network blip) never blocks the local save or breaks the request — the Admin panel just tells you the edit is local-only and will not survive a restart, so you know to retry or check the token before you rely on it.

Costs nothing: GitHub API access is free for personal repos, and the write happens from the already-running Render Free service — no new infrastructure.



## Retries and error tags

**Retries.** Hops that count as "unlimited" (NVIDIA NIM, `limitType: "unlimited"`, `retryAsUnlimited: true`, Literouter with no `dailyCap`, or a hop whose written limits are all huge) retry a failed request up to 100 times with a growing pause (0.25s up to 4s). Two rules decide when they stop early:

- The first attempt is free. The retry window only starts counting after the hop's *first failure*, so a request that thinks for five minutes and then dies still gets its retries.
- The window is only checked **between** attempts: an attempt already running when it ends is never cut short. That is why a message can say "after 3 attempts over 15m 7s" with a 10m window: the total runs from the hop's start, the window from its first failure. When the last attempt was long the error says so ("…the 10m retry window (counted from the first failure) ran out; attempt 3 began inside it and was allowed to finish, taking 5m 3s").
- Each retry line says how long the failed try waited, the timeout that applied, and whether the HTTP status came from the provider (`attempt 1/100 failed after 4m 58s (GATEWAY_TIMEOUT · HTTP 504; timeout set to 20m 0s, HTTP 504 came back from the provider)`). A `TIMEOUT` is our own timer firing; a status code is the provider's (or a gateway in front of it).
- A hop with a fallback behind it gets a 45s retry window, so the chain moves on quickly. The **last** hop in a chain has nothing to fall back to, so it gets 10 minutes. Override either per hop with `"retryBudgetMs"` in `models.json`.

**Errors that can't fix themselves are not retried, even on an "unlimited" hop:** a bad key (`AUTH` — also when a gateway reports it as a 500 with "invalid API key" in the body), a malformed request, context too long, an exhausted quota (`QUOTA`). A `404` (`NOT_FOUND`: the provider doesn't have that model) — or a 400/410/422 whose message says the model doesn't exist ("The model `x` does not exist", "unknown model", `model_not_found`; providers disagree on the status code) — and a bad URL / TLS certificate (`NET_CONFIG`) stop retrying that hop but still fall through to the next hop. A DNS failure gets 3 tries. Everything else transient (5xx, 429, 408, timeouts, resets) keeps retrying as described above. The 404 rule assumes a 404 is permanent; if NIM ever answers 404 while an endpoint warms up, take `NOT_FOUND` out of `NO_RETRY_BUT_FALL_BACK_TAGS`.

It also stops retrying as soon as the client disconnects (`CLIENT_GONE`). Retries only cover failures *before* the answer starts streaming; once tokens are flowing to the client a drop cannot be replayed (see the stream-cut handling in the streaming code). A 4xx whose body says degraded / overloaded / try again is treated as temporary on retrying hops.

**Error tags.** Every failure is tagged in the logs (coloured in the Admin log view), in the `X-QProxy-Error-Tag` response header, and at the start of the error message the client shows:

| Tag | Meaning |
|---|---|
| `TIMEOUT`, `GATEWAY_TIMEOUT` | no answer within the hop's timeout / provider gateway gave up |
| `NET_RESET`, `NET_DNS`, `NET_REFUSED`, `NET_ERROR` | connection dropped / hostname not found / refused / other network failure |
| `RATE_LIMIT`, `QUOTA` | HTTP 429 / provider says quota or credits are used up |
| `CONTEXT_TOO_LONG` | request larger than the model's context window |
| `AUTH`, `BAD_REQUEST`, `NOT_FOUND`, `MODERATED` | bad key / request rejected / model missing / blocked on content |
| `UPSTREAM_5XX`, `UPSTREAM_DEGRADED` | provider server error / provider reports the model degraded or busy |
| `NO_HOP` | every hop in the chain was inactive, skipped, or out of budget |
| `TOKEN_CAP` | `finish_reason=length`, the model hit `max_tokens` |
| `STREAM_CUT` | the stream ended without a finish signal |
| `CLIENT_GONE` | the client disconnected first |

**Error messages are short on purpose.** The provider's own message is reduced to one line (Google wraps its errors in an array, which is unwrapped). A model with a single hop never mentions hops, chains or attempts; a multi-hop chain keeps the `attempts` trail and `X-QProxy-Fallback-Path`. A skipped hop says exactly why, with the numbers (e.g. `request ≈ 15,000 input tokens is over the max request size of 14,000 set for this model`, or `tpm limit: 12,000 of 16,000 input tokens already used this minute and this request needs ≈ 6,000 — try again in ~34s`). `try again in ~Ns` (also the `retry_after_s` field and a `Retry-After` header) is only given when waiting would actually help: the per-minute request limit was hit, or the per-minute token limit was already part-used but the request would fit in an empty minute. A request bigger than the whole per-minute limit, or a used-up daily limit, gets no countdown.

## Admin panel: staying signed in and remembered settings

- **Stay signed in.** The login screen has a *Stay signed in on this device* box (on by default). It keeps the admin key in this browser's `localStorage` (plain text, so anyone who can use this browser profile can open the panel), and the next visit goes straight in. **Sign out** (top right) forgets it. If you change `ADMIN_KEY` on Render, the saved key is rejected once, forgotten, and you are asked again. A `?key=` in the address is used and then removed from the address bar.
- **Remembered view.** The page remembers, per browser: the *Most used / Most recent* tab, the provider tab you were on (All, Literouter, …), which warning categories are open, the log's level chips, order, grouping and auto-refresh, the model-list filters, and the Model tester's provider, models, prompt and max tokens. A remembered value that no longer exists (a removed provider, say) is ignored.
- **Click to copy.** Model names (on the cards, in the usage lists and table, and in tester results) copy on click, with a *Copied to clipboard* popup that goes away by itself.
- **"Most used" is kept across restarts.** The per-model counts (requests, errors, last used, skips) are saved in `usage-state.json` and read back at boot. They are written at most every 5 minutes while requests flow, and once more when the service shuts down (Render sends SIGTERM when it sleeps or redeploys), so a hard crash can lose up to 5 minutes of counts. They are all-time totals; delete a model's row by removing it from `usage-state.json` if you ever want a fresh count.

## Warnings and the update check

- **Warnings are grouped by kind** and each group folds: *Setup*, *No longer listed*, *Turned paid*, *Limits changed*, *Free windows ending*, *Deprecated models*, *Deprecation dates*, *Experimental / unverified*. The header shows how many rows are inside. Groups that need a decision start open; the long *Deprecated models* list starts closed. Open/closed is remembered. GitHub sync working is one quiet line; GitHub sync *not* set up is a warning under *Setup*.
- **API call.** Next to each provider's *Check … for updates* button there is an **API call** button. It shows the exact request the check makes (`GET <provider>/models`), a `curl` line to repeat it by hand (with a placeholder key), the `curl` line for this proxy's own check (`/admin/api/sync/<provider>`), and **Send it now**, which makes the call from the server and shows the status, timing, model count and the provider's raw answer (the real key never reaches the page). API: `GET /admin/api/sync/<provider>/raw` describes the call, `?send=1` also sends it. The answer also lists **every model the provider lists** (all pages, not just the first) next to **every model Q-Proxy has from that provider**, with the two differences: *listed but not in Q-Proxy* and *in Q-Proxy but not listed*. The call is hardened the same way for the update check: it follows paging, accepts `data`, `models` or a bare list, retries once on a network error, 429 or 5xx, and says plainly when no key is set instead of sending a call that cannot work.

## Model tester

The Admin panel's **Model tester** sends one tiny real request straight to a provider and tells you what the answer means: **works**, **works (no text)** (it answered but spent every token thinking — raise max tokens), **paid — needs balance**, **model not found**, **key rejected**, **quota / credits used up**, **rate limited (alive)**, **request rejected**, or **no API key set**. Pick a provider, type one model per line, optionally change the prompt or max tokens, press *Test*. Each line can be either a **provider's own model id** (`glm-4.7-flash`, tested on the provider you selected) or **one of your own model names** from `models.json` (`kimi`, `glm-5.3-flash-lr`): then every hop of that entry is tested, each on its own provider, and the row shows `yourname → provider's id`. If a provider id is also one of your names, write `provider:id` (`zai:glm-5.3`) to force the provider's id. *Load my configured models* fills the box with the selected provider's ids (adding the prefix where needed). Click any model name in the results to copy it. Up to 25 models per run, tested one after another; *Stop* ends a run early.

- It works for any model id, including ones that are not in your `models.json` or in the provider's `/models` list (that is how you check a model that looks gone but isn't).
- It goes straight to the provider: no routing, no fallbacks, no retries, and nothing is counted in usage, cooldowns or warnings, so a test never changes how the proxy behaves. It does spend one real request of that provider's quota, and it uses the provider's first key when there are several.
- API: `POST /admin/api/test-model {provider, model, prompt?, maxTokens?}`; `GET /admin/api/test-model/configured?provider=zai`.
- **Test this config.** In the model editor, each hop has a *Test this config* button. It sends one tiny request with that hop's reasoning fields exactly as they are on screen (saved or not), built the same way a real request builds them, and shows what was sent plus the verdict. *accepted* only means the provider did not reject the fields (some providers silently ignore fields they don't know); the answer also says how many characters of thinking came back. A *request rejected* answer is the provider refusing the fields. The result disappears when you change a field. API: `POST /admin/api/test-model/config {hop:{provider, model, reasoningSchema, reasoning, reasoningFieldEnabled, reasoningFieldKeys, reasoningFieldTransport}, prompt?, maxTokens?}`.

## Logs

- **Time zones.** Render's servers run in UTC, and every stamp Q-Proxy writes to the console is UTC (`HH:MM:SS.mmm DD-MM-YYYY UTC`; a line at boot prints the server clock and zone to confirm it). The Admin panel converts to your browser's local time and says so above the log. Render's own dashboard also prefixes each line with its own 12-hour time, which is a separate clock — when comparing the two, trust the stamp inside the line.
- **Level chips.** Pick any combination of ERROR / WARN / INFO / THINK / REPLY / PROMPT. With nothing picked every level shows; the first click isolates that level ("X only"), further clicks add or remove levels, and **All** resets. The API takes the same thing as `?level=ERROR,WARN`.
- **Order and grouping.** *Oldest first / Newest first* flips the list. *Group by request* puts each request's lines in one chunk (ordered by when the request started, lines inside stay in time order) with a line count and ERROR/WARN badges in its header; lines with no request id stay where they are. Click a chunk header to fold it, click the ▾ on a THINK / REPLY / PROMPT block to fold that block to a one-line preview, or use **Collapse all / Expand all**. Folds survive auto-refresh but reset when you reload the page.
- **Request ids.** Every line a request writes carries a short id (`#k3f9`). In Render, search the id; in the Admin log, click a `#id` chip (or type it in the box) to show only that request. This is what keeps two parallel requests apart.
- **Admin log holds 1000 entries** (`RECENT_LOGS_MAX`) and auto-refreshes every 5s by default (untick to pause; it doesn't redraw while nothing changed, so text selection survives).
- **PROMPT** entries (one per request) show what was actually sent — each message's first 300 characters, up to 100 messages. The Render console still prints one `[msg N]` line per message.
- **THINK / REPLY** blocks are stitched live in the Admin log, and a copy of each is written to the Render console when the stream finishes (every line prefixed with the request id), so Render no longer has only per-chunk lines.
- **Waiting notices.** From the moment a request arrives until the model's *first output* (thinking counts as output) an Admin/console line appears once 10s pass with nothing back, then again at 30s, 60s and every minute: `⏳ still waiting for nvidia/… to start answering — 2m 0s and no output yet (queue/connect time, not thinking)`. Fast models never print one. When output finally starts after a long wait you get `✓ first output arrived after 4m 14s`, and the end-of-stream line shows both clocks: time streaming, and time since the request arrived.
- **Client hang-up.** When the client stops or disconnects, what happens to the in-flight request depends on the hop: a hop that is **not** allowed to finish gets its upstream call aborted (including one still waiting in the provider's queue), so nothing runs for nobody. A hop that **is** allowed to finish keeps going and writes the whole reply to the Admin logs, exactly as for any other request (only the client's chat does not get it). See "Finish after disconnect" below.

## Limits, waiting and defaults

### What a hop's quota is counted in (limit basis)

Every hop has a **basis**, worked out from its own numbers (or set with `"basis": "points" | "tokens" | "both"`, or the *Limit basis* select in the hop editor):

| Basis | Meaning | Examples |
|---|---|---|
| **points** | Every request is one try; tokens never matter. | NVIDIA (~40 requests/min per account), OpenRouter, Literouter, Z.AI, AMD |
| **tokens** | Per-minute tokens are what runs out. | A token-metered provider with a TPM and no request limit |
| **both** | Request counts and per-minute tokens both bind. | Google AI Studio Gemma: 30 requests/min **and** 16K input tokens/min |

**Huge limits count as no limit.** A number far above anything you will reach is ignored when deciding how a hop behaves: 14,400 requests/day and 250K tokens/min will never be what stops you. The lines are 10,000 requests/day, 300 requests/min and 250,000 tokens/min (change them in **Admin → Defaults → Global**). So a Google model with a huge token limit but 20 requests/day is a points hop, and a hop whose written limits are *all* huge is treated as unlimited (the long "unlimited" retries). The small numbers are the edge cases that decide behaviour. `GET /admin/api/hop-behavior` lists, for every hop, its basis, whether it counts as unlimited, its requests/min cap and its finish-after-disconnect default.

### Checks made before a try is spent

Before anything is sent, Q-Proxy checks, in this order: the hop is `active`; it supports tools if the request uses them; the request fits the hop's max request size; the hop's daily budget has room (Literouter per-model and premium pool, OpenRouter per key, Google requests/day); Google's requests/min and input-tokens/min windows have room for *this* request (so with a 16K tokens/min limit, sixteen 1K messages go out and the seventeenth is held back instead of erroring); and the **requests/min gate** has a free slot. A hop that fails a check is skipped (or waited on), and no try or token is used.

**Requests/min gate.** Any hop with a requests/min cap (NVIDIA ships with 40; any other provider via its `rpm` field or a default) is paced by a sliding 60-second window per provider account. A request that would exceed it waits for the window to open (`[rpm]` line in the log), unless the *same model* is next on another provider, in which case it goes there. The try is counted whether it succeeds or fails. Set the cap above the "huge" requests/min line to switch it off.

### Waiting

- **Smart waiting.** An attempt waits for its first output for the provider's default (5 minutes unless changed in Defaults); a `timeoutMs` on the hop always wins. If no other hop could take the request right now (inactive, out of quota, over its max request size, no tool support), the hop is allowed the patient wait (30 minutes). If the next usable hop serves the **same model** on another provider, a timeout hands over to it instead of retrying here. If only a **different** model is behind an unlimited hop, it waits the patient time. A `[patience]` log line appears whenever the wait differs from the normal one.
- **Two timeouts per hop.** `timeoutMs` = how long to wait for the FIRST output. `idleTimeoutMs` = how long the reply may go silent once it is streaming; on a stall the upstream is closed and the client keeps what streamed (`[STREAM_STALL]` then `[STREAM_CUT]`). axios's own timeout is socket-idle for the whole stream, so a long first-output wait would otherwise also allow a long mid-reply stall.
- **Skip this hop.** Admin → Logs shows requests still waiting for their first output, with a **⏭ Skip this hop** button (only when another usable hop is behind it). It cancels just that attempt and moves to the next hop (`[SKIPPED]` in the log). Not offered once the hop has started answering. API: `GET /admin/api/inflight`, `POST /admin/api/skip-hop {rid}`.

### Finish after disconnect

When the client drops while a hop is answering, the hop is either cancelled or allowed to finish and write the reply to the log (so it can be pasted back in). The default is **on for NVIDIA and every points-based hop** (the try is already spent, so finishing costs nothing extra) and **off where tokens bind** (a ghost reply would eat the per-minute tokens the retry needs), unless the hop's limits are all huge. Hop fields: `finishAfterDisconnect` (true/false overrides the default) and `maxConcurrent` (1 = the provider allows one generation at a time, so a ghost generation would block the retry and it is never kept). A finishing request is stopped after the safety cap (30 minutes).

Only the try that is already running is allowed to finish. If it fails, nothing is retried and no fallback hop is started, because nobody is waiting for the answer (`request ended — the client had already left and this try failed, so it was not retried`).

**Stop.** Every running request is listed in Admin → Logs with a **⏹ Stop** button: *waiting for first output*, *answering*, and *client left, still finishing*. Stop cancels the upstream call at once — no retry and no next hop — and whatever had arrived stays in the log (`⏹ stopped from the admin panel`). If the user's client is still connected, it is closed out cleanly: a stream gets a final `stop` chunk and `[DONE]` so the chat keeps what it has; a call that had not started answering gets an HTTP 499 JSON error (`stopped_by_admin`). Some chat apps retry on an error, so a stopped call can come back as a new request.

### Admin → Defaults

The **Defaults** panel (and `GET/PUT /admin/api/defaults`) edits the numbers a hop falls back on when its own field is blank. Per provider: first-output wait, silence limit mid-reply, requests/min cap, finish-after-disconnect. The last row, **Every other / new provider**, covers any provider without a row of its own, including ones added later. Globally: the patient wait, the finish-after-disconnect safety cap and the three "huge" lines. Every duration (here and on the hop's **Timeout** and **Silence limit mid-reply** fields) is a number plus a unit: **ms**, **s** or **min**. It is stored as milliseconds; a saved value is shown in the largest unit that divides it evenly (90000 → 90 s, 1200000 → 20 min, 2500 → 2500 ms). Blank fields show the built-in value in grey; the grey hints in the hop editor follow whatever is saved here.

Lookup order for one provider: *your value for that provider* → *built-in value for that provider* (NVIDIA: 40 requests/min, finish-after-disconnect on) → *your "every other provider" value* → *built-in value* (5 minutes). Values are saved to `defaults.json` and, with GitHub sync on, committed like the other config files (`GITHUB_DEFAULTS_PATH`, default `defaults.json`). Environment variables `QP_PATIENT_TIMEOUT_MS`, `QP_STREAM_IDLE_MS`, `QP_DETACH_MAX_MS`, `QP_BIG_RPD`, `QP_BIG_RPM`, `QP_BIG_TPM` change the built-in values; `QP_RPM_WINDOW_MS` changes the 60-second window (for testing).

### Reading model pages and the limit schema

- **Read page text (admin → hop → ⚙ Setup).** Paste a model page's API-reference / playground / model-card text (or a build.nvidia.com link, which usually only returns an empty shell) and press **📖 Read page text**: it fills the effort-values list, shows default/omitted behaviour and max_tokens limits, and flags pages that contradict themselves. Nothing is applied until you press Scan → Apply. Only the allowed hosts are fetched, over https, without following redirects.
- **limit-schema.json.** Verified per-provider limit records (unit × scope × window), the stop order and error classes, served at `GET /admin/api/limit-schema`. Reference data: it does not enforce anything; the hop fields above do. Hops may carry an optional `limits` array in the same shape, which is validated and reported only.

## Hosts that cut silent connections, and bandwidth (Railway, Render)

- **Keep-alive pings.** Railway closes a request that has sent no data for 5 minutes (15 minutes at most even when data flows). A queued NVIDIA hop can be silent longer than that, so a *streaming* request that has had no output for `QP_KEEPALIVE_AFTER_MS` (default 200000 = 3m20s) gets an SSE comment line (`: keep-alive`) every `QP_KEEPALIVE_EVERY_MS` (default 20000) until the model's first output arrives. Clients ignore comment lines. Set `QP_KEEPALIVE_AFTER_MS=0` to turn it off. Non-streaming requests cannot be kept alive this way. If the request then fails after pings have started, the "200 OK" has already been sent, so the error text arrives inside the stream as a `data: {"error": ...}` event followed by `[DONE]` instead of as an HTTP error status.
- **Admin Logs bandwidth.** `/admin/api/logs` (and `/dashboard/api/logs`) are gzip-compressed when the browser accepts it, an unchanged log is still answered with a tiny 304, and a hidden browser tab pauses its 5-second auto-refresh. A big log re-sent every 5 seconds while requests run is real outbound traffic on hosts that meter it (Render Hobby: 5 GB/month, $0.15/GB over).
- Tests for both: `node test/run-keepalive-tests.js`.

## Security

- **Keys.** The bearer lookup uses a null-prototype map, so `Bearer constructor`, `__proto__` and similar names are rejected like any wrong key. The scheme match is case-insensitive on every route. The admin key is compared in constant time.
- **Wrong-key lockout.** `/v1/chat/completions`, `/dashboard` and `/admin` all count wrong keys per IP: 5 strikes, then a lockout starting at 30 seconds and doubling up to 1 hour. A correct key clears the count. The counting maps prune old entries.
- **Public endpoints.** `/health` only returns `{"status":"ok"}` unless you send `X-Admin-Key: <ADMIN_KEY>` (then it returns the full usage report). `/budget` needs the admin key.
- **Logs.** Set `LOG_PROMPT_CONTENT=false` to keep message text out of the console and Admin logs (default: logged).
- **Repo.** `.gitignore` keeps `node_modules/`, `.env`, logs and `test/scenario.json` out of commits.
