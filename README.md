# NightFix AI

NightFix AI has a strict TypeScript CLI, a reusable logger, a local Tirion repair adapter, and Phase 3 routing with optional read-only cloud advice. The CLI still prints a startup message and exits; it does not run repairs or connect to external services on its own.

## Run locally

Use Node.js 24 and PowerShell. From the project directory:

| Command | What it does |
| --- | --- |
| `npm.cmd ci` | Install the development dependencies from the lockfile. |
| `npm.cmd run dev` | Run the CLI directly from TypeScript. |
| `npm.cmd run typecheck` | Check the source and tests without generating JavaScript. |
| `npm.cmd test` | Run the logger, adapter, and routing tests with Node's test runner. No tests call live models. |
| `npm.cmd run test:coverage` | Run the same tests with coverage and write `coverage/lcov.info`. |
| `npm.cmd run build` | Compile the CLI, logger, and adapter into `dist/`. |
| `npm.cmd start` | Run the compiled CLI after building it. |

## Tirion repair adapter (Phase 3)

1. Install a trusted native Tirion executable (an `.exe`, not a `.cmd` wrapper, on Windows). In a trusted runtime environment, configure the Tirion `ollama` provider profile for your intended local Ollama endpoint and make `qwen3.5:9b` available. Pin the Tirion installation and confirm its v1 `result-json` output before enabling unattended repairs.
2. Import `createTirionAdapter` from `src/integrations/tirion.ts` (compiled entry: `dist/integrations/tirion.js`). Pass the absolute `executablePath`, a canonical `authorizedRoot`, and exact canonical `authorizedWorkspaces` from trusted operator configuration, not from a repair request. Use isolated, disposable workspaces. An allowlisted directory does not authorize launching in its descendants. Relative paths, parent traversal, and symlink/junction aliases to a different real path are rejected.
3. Call `adapter.repair({ workspacePath, prompt, signal })`. The prompt is sent through stdin, not a shell or command-line argument. Tirion runs in Build mode with workspace access, required shell sandboxing, fail-on-ask, a tool allowlist of `read_slice`, `list_dir`, `grep`, `glob`, and `apply_patch`, explicit denial of `shell`, and no subagents or automatic memory saving. The session is ephemeral. Defaults are 120 seconds, 12 model requests, and 1 MiB of combined stdout/stderr; operator options can set positive integers up to 600 seconds, 50 requests, and 8 MiB. Input is capped at 64 KiB.
4. Treat `verification_required` as a receipt, not a verdict. Inspect the diff and run trusted, deterministic checks in a separate verifier before accepting a change. Run checks that execute repository code under their own isolation; a repair can change code and scripts those checks load. There is no adapter API to commit or push, and it does not invoke Git or a verifier. Any failure, including timeout, cancellation, malformed results, or unsafe runtime flags, may leave partial edits; discard or inspect the workspace rather than assuming rollback. Omega orchestration is not wired in.

### Live smoke test (manual)

From a standalone PowerShell terminal in the NightFix AI project directory (not from inside Tirion), run the following after installing dependencies and configuring Tirion's `ollama` profile for local Ollama with `qwen3.5:9b`. Use a trusted native `tirion.exe` on `PATH` and a disposable checkout at the exact path shown:

```powershell
$tirionExe = (Get-Command tirion.exe -CommandType Application -ErrorAction Stop).Source
npm.cmd run smoke:tirion -- "$tirionExe" 'E:\Hackthon' 'E:\Hackthon\nightfix_adapter_demo'
```

The three required arguments are the absolute executable path, the canonical authorized root, and the exact canonical repository path. The script allowlists only that repository and uses the adapter's default controls and limits. It asks Tirion to edit only `cart.mjs`, leave tests unchanged, and not run shell commands, commit, or push. The live run can modify `cart.mjs`.

The script reports the adapter status, Tirion outcome, session ID, elapsed milliseconds, and effective model. Exit `0` means a `verification_required` receipt was returned, not that the repair was accepted. Inspect the diff and verify it separately. Exit `1` means an adapter invocation failed; the error is reported and receipt fields the adapter did not return are `null`. Exit `2` means required arguments were not supplied correctly. Inspect or discard the checkout even after a failure: a failed run can leave edits behind.

### Security boundaries and limitations

- Approval checks identify the launch directory at preflight, not every file a permitted tool may touch. They are not race-proof if another process can replace paths before launch, and do not pin a checkout's contents, nested repositories, mount points, or internal links. Use private workspaces with stable parents, no secrets, read-only/protected Git metadata where possible, and no privileged host mounts. Use OS-level isolation when untrusted repositories or edits are in scope.
- The executable, inherited environment, Tirion settings (including repository settings), and Ollama endpoint are trusted operational dependencies. The allowlist limits model tools, not startup hooks, enabled integrations, or code executed by the runtime itself. Use a dedicated runtime configuration and service account with no unnecessary integrations or credentials. The v1 receipt is self-reported; `sandbox_degraded: false` and `approval_bypass: false` are not independent attestations.
- The parent enforces its own deadline while the process runs and attempts to kill the direct child, closing its pipes on cancellation, overflow, or timeout. On Windows, Node's `kill('SIGKILL')` forcibly terminates the direct process only; descendants and separate services such as Ollama can survive. On other platforms this adapter also does not kill a process tree. Use an external supervisor (such as a Windows Job Object or a container) if tree-wide termination is required.
- NightFix logs only fixed execution metadata and failure categories, not prompts, paths, session IDs, stderr, or model text. Ephemeral sessions are not a guarantee that Tirion, its telemetry or diagnostics, or the provider will never retain input. Do not put credentials in repair prompts or workspace files.

## Phase 3 routing and read-only advice

Use one `RoutingBudget` (`src/model-routing.ts`) per run and a stable issue ID per issue. `decideRoute(budget.snapshot(), input)` is a deterministic preview; it does not reserve anything. For budgeted dispatch, pass that same ledger to `createRoutedRepair` (wraps the existing Tirion repair adapter) and `createProfessorAdapter` (handles both advisory roles). The low-level local adapter and standalone smoke command remain available without the ledger. The operator or future workflow supplies outcomes from an independent verifier; a model receipt, claimed result, or ambiguous process failure is not a verified repair failure.

| Condition | Route |
| --- | --- |
| Initial, routine, or unverified failure | Local `ollama / qwen3.5:9b`, if local attempts remain. |
| Independently verified complex failure after a local attempt | Professor `chatgpt / gpt-6.2-sol`, if authorized and within budget. |
| Independently verified architectural failure after a local attempt | Architect `chatgpt / gpt-6.3-astra` only with explicit Architect opt-in and authorization. Without Architect opt-in, consider Professor. |
| Cloud disabled, approval missing, or advisory budget exhausted | Continue locally if attempts remain; never switch accounts or silently try a different cloud model. |
| Permission violation, unsafe diff, sandbox failure, or suspected secret exposure | Stop the issue. Record that status even if the issue is later reclassified. |

Cloud is disabled unless a trusted operator sets `cloudEnabled: true`. Architect also requires `architectEnabled: true`. Neither flag authorizes disclosure. Each `consult` call needs an explicit approval for that issue, exact recipient role, and exact reviewed payload (`summary`, verification observations, and approved relative paths with optional excerpts). This API is a trusted application boundary: do not let repository contents, model text, or untrusted users construct approvals or report verification. The adapter never reads evidence from a checkout. It projects the approved data onto a narrow schema, bounds sizes, rejects unsafe path syntax, control characters and recognizable secrets, and transmits only the resulting payload via stdin. Secret checks are heuristic; do not approve raw logs, full diffs, credentials, or material of uncertain sensitivity.

Professor and Architect run the trusted native Tirion executable in a fresh empty directory under the operator-provisioned `isolationRoot`, never with the repair checkout as the working directory. Both use Build mode to pin the selected provider and model rather than inheriting an Ask or Plan route. The deny-all tool filter, manual access, required sandboxing, fail-on-ask, no subagents, no automatic memory saving, and ephemeral sessions constrain the launch. No model tools are authorized, including file edits, shell, Git, web, MCP, browser, and subagents. Provision a dedicated, trusted Tirion runtime with no startup hooks, integrations, ambient repository context, or provider/account fallback; use one configured, authorized `chatgpt` profile. In that dedicated profile, set `request_max_retries`, `stream_reconnect_max_retries_without_progress`, `capacity_retry_window_ms`, and `stream_connect_failure_retry_window_ms` to `0`, and use no retrying gateway. This is an operator prerequisite: the adapter bounds Tirion model steps and stops further consultations on a limit error, but headless model-step caps alone do not count Tirion's internal HTTP retries. The optional flags do not isolate Tirion itself or control provider retention. Confirm the installed Tirion version's `result-json` receipt, effective restrictions, schema support, and model routing before production use. The user-verified model routes do not by themselves verify the new advisory path; Astra and the restricted cloud adapter have not been live-tested here.

The ledger reserves attempts synchronously before dispatch and does not refund failed requests: at most two local repairs and one Professor consultation per issue, at most five Professor consultations and one Architect consultation per run. Caps can be lowered, including to zero. Only one cloud request may be in flight per ledger. Rate-limit and quota responses close cloud routing for the rest of the run; unsafe runtimes and unclassified execution failures also fail closed. Advisory invocations default to a 90s timeout, one model request, 2,048 output tokens, low reasoning effort and 128 KiB of combined stdout/stderr. The operator can configure limits within hard caps (180s, two requests, 4,096 output tokens, medium reasoning effort and 256 KiB); output tokens and reasoning effort are Tirion/provider controls, not a separate hard count of hidden reasoning tokens. The existing local adapter retains its own process limits.

Tirion is asked for JSON with no schema retry. NightFix independently validates the receipt and six advice fields: root cause, affected files, repair steps, risks, regression tests, and acceptance criteria. Only validated advice produces `qwenContext`, labeled as untrusted guidance for a later local repair. This is not an executable plan and does not replace the local repair scope or diff verification. The adapter does not dispatch Qwen automatically.

`RoutingSnapshot` is a versioned JSON-safe checkpoint shape containing counters, issue stops, and cloud pending/stop state, without evidence, approvals, or advice. **There is no crash-safe persistence, restore API, cross-process coordination, or Omega orchestration yet.** Omega must durably record reservations before dispatch and treat unfinished reservations as spent and potentially sent after a crash; it must not resubmit them automatically. Starting a new in-memory ledger resets the counters, so reuse the existing instance for the life of a run.

### Professor live smoke test (manual, opt-in)

Run this only from a **standalone PowerShell terminal**, not from Tirion. Start in the NightFix AI project directory with dependencies installed. Use a trusted native `tirion.exe` and the dedicated `chatgpt` profile described above. Before authorizing the request, make sure the profile uses the intended account with transport retries disabled and no retrying gateway; the CLI's single model-step limit does not count internal HTTP retries.

```powershell
$tirionExe = (Get-Command tirion.exe -CommandType Application -ErrorAction Stop).Source
$isolationRoot = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('NightFixProfessor-' + [guid]::NewGuid())) -ErrorAction Stop).FullName
npm.cmd run smoke:professor -- "$tirionExe" "$isolationRoot" --authorize-one-sol-request
```

Use a canonical isolation path outside any checkout. The authorization flag permits one Professor consultation on `chatgpt / gpt-6.2-sol` with the fixed synthetic evidence: a 100 subtotal at a 10% discount should total 90, the simulated verifier observed a mismatch, and the only file label is `cart.mjs`. The command does not read the fixture, transmit source excerpts, run a local repair, enable Astra, or retry advice. It uses the existing deny-all advisory adapter with low reasoning effort, one model step, and bounded output.

Exit `0` means the completed receipt and structured advice passed validation; it does not mean a repair ran. Exit `1` reports an advisory failure or blocked route without claiming an effective model when no valid receipt was returned. Exit `2` means the invocation did not include the required arguments and authorization. The JSON result reports outcome, model, duration in milliseconds and validation status without printing advice or raw diagnostics.

## Continuous integration

On pushes to `main`, GitHub Actions checks types, runs the unit tests with coverage, and builds with Node.js 24 on Ubuntu. The build job passes `coverage/lcov.info` to the SonarQube job, which uses GitHub OIDC for authentication and waits for the SonarQube Cloud quality gate. The SonarQube Cloud project must be set up for CI-based secretless analysis; no SonarQube token needs to be stored in GitHub.

## Logging

The logger writes readable terminal lines and appends one JSON object per line to `logs/nightfix.jsonl` by default. Each entry has a UTC ISO 8601 timestamp, level, component, and message; callers can add session and task IDs. The supported levels are INFO, WARN, ERROR, DEBUG, and SUCCESS.

Basic redaction masks values labeled with common credential fields, such as `password`, `api_key`, `token`, or `Authorization`, before either output. It does not detect arbitrary secrets, so never pass credentials to the logger. Logs are local and are not rotated automatically. Generated logs, compiled files, and dependencies are ignored by Git.
