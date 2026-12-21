# NightFix AI

NightFix AI has a TypeScript CLI and an Omega repair workflow that runs locally by default. The workflow can optionally request advisory-only cloud guidance after independent verification. The default CLI still prints a startup message and exits; it does not run repairs or connect to external services on its own.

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
4. Treat `verification_required` as a receipt, not a verdict. Inspect the diff and run trusted, deterministic checks in a separate verifier before accepting a change. Run checks that execute repository code under their own isolation; a repair can change code and scripts those checks load. There is no adapter API to commit or push, and it does not invoke Git or a verifier. Any failure, including timeout, cancellation, malformed results, or unsafe runtime flags, may leave partial edits; discard or inspect the workspace rather than assuming rollback.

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

`RoutingSnapshot` is a versioned JSON-safe checkpoint shape containing counters, issue stops, and cloud pending/stop state, without evidence, approvals, or advice. **There is no crash-safe persistence, restore API, or cross-process coordination yet.** Phase 4 does not replay or resume dispatch. Future durable execution must record reservations before dispatch and treat unfinished reservations as spent and potentially sent after a crash. Starting a new in-memory ledger resets the counters, so reuse the same ledger for related runs.

### Professor live smoke test (manual, opt-in)

Run this only from a **standalone PowerShell terminal**, not from Tirion. Start in the NightFix AI project directory with dependencies installed. Use a trusted native `tirion.exe` and the dedicated `chatgpt` profile described above. Before authorizing the request, make sure the profile uses the intended account with transport retries disabled and no retrying gateway; the CLI's single model-step limit does not count internal HTTP retries.

```powershell
$tirionExe = (Get-Command tirion.exe -CommandType Application -ErrorAction Stop).Source
$isolationRoot = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('NightFixProfessor-' + [guid]::NewGuid())) -ErrorAction Stop).FullName
npm.cmd run smoke:professor -- "$tirionExe" "$isolationRoot" --authorize-one-sol-request
```

Use a canonical isolation path outside any checkout. The authorization flag permits one Professor consultation on `chatgpt / gpt-6.2-sol` with the fixed synthetic evidence: a 100 subtotal at a 10% discount should total 90, the simulated verifier observed a mismatch, and the only file label is `cart.mjs`. The command does not read the fixture, transmit source excerpts, run a local repair, enable Astra, or retry advice. It uses the existing deny-all advisory adapter with low reasoning effort, one model step, and bounded output.

Exit `0` means the completed receipt and structured advice passed validation; it does not mean a repair ran. Exit `1` reports an advisory failure or blocked route without claiming an effective model when no valid receipt was returned. Exit `2` means the invocation did not include the required arguments and authorization. The JSON result reports outcome, model, duration in milliseconds and validation status without printing advice or raw diagnostics.

## Phase 4: Omega repair workflow

Call `createNightFixWorkflow({ scope, tirion, runTests, verificationSuiteId?, budget?, onCheckpoint? }).run({ issueId, attemptId?, description }, signal?)` from `src/integrations/omega-workflow.ts`. Use a stable issue ID and a unique attempt ID; the workflow generates a UUID if the caller omits it. Supply the exact canonical disposable repository, absolute paths to trusted Git and Tirion executables, the canonical Tirion authorization root, explicit existing editable files and protected test files, and a trusted test runner. The caller can pin `scope.expectedBaseline`; otherwise preflight captures the current commit. These are host configuration, never issue fields. `omega-task.ts` defines the serializable `RepairTask`: identity, exact target and baseline commit, source allowlist, validated plan, test-suite ID and requirements, selected local route, and pre-dispatch budget snapshot. The test callback stays outside the serialized task; its suite ID is a label, not a command. This opt-in API does not change `npm start` or Phase 3. The Phase 4 path does not schedule work or dispatch cloud calls; a cloud-enabled ledger alone still does not authorize dispatch. See Phase 5B for the separately configured advisory branch.

The implementation uses the installed **Omega 1.8.3** SDK `agent` and `tool` factories and Core `defineWorkflow`, `inputStep`, `agentStep`, `toolStep`, `outputStep`, `OmegaRuntime`, `ProviderRegistry`, `ToolRegistry`, and `AgentWorkflowRunner.run`. Six nodes run sequentially: `input → planner → validate → repair → verifier → final`.

1. **Planner:** Core `createOllamaChatProvider` requests JSON from `ollama:qwen3.5:9b` at `http://127.0.0.1:11434` without redirects, credentials, tool access, memory, or model retries. It sees the issue and the editable path labels, not repository files. NightFix checks the model's bounded JSON for exactly `rootCause`, `files`, and `steps`; `files` must be a nonempty subset of the operator's edit scope. Plan prose is untrusted and never executed as a command.
2. **Repair:** A deterministic Omega tool step checks the full `RepairTask` handoff against the host-assembled task. It claims the attempt before awaiting or reserving budget, rechecks the baseline, and calls `createRoutedRepair` with the unchanged restricted Tirion adapter. A duplicate attempt ID on the same workflow instance is refused, even after failure or cancellation. The handoff to verification is a projected Tirion receipt bound to the same issue and attempt, not a claim that tests passed. The Phase 4 path does not retry a failed repair.
3. **Verifier:** A separate deterministic Omega tool step compares the working tree, HEAD, index, and Git metadata with the baseline. Preflight rejects staged changes via cached Git comparison; later index changes are detected from the saved index bytes. It permits only byte changes to existing regular files approved by both the operator and the plan. Edits to tests, unexpected ignored or untracked paths, commits, unsafe links, and other scope violations stop the workflow. Only then does it run the preconfigured test callback. It requires an actual exit code of `0` without a signal and rechecks the workspace after tests. `verified` requires both Omega success and this independent result, not any AI text.

`run` returns `verified`, `rejected` (policy or candidate denial), `failed` (execution or infrastructure error), or `cancelled`. `AgentWorkflowRunner`'s `onEvent` projects genuine events with issue and attempt IDs, node roles, run and trace IDs, and timestamps. Step and run durations are derived from Omega's recorded times. The result includes the configured route, baseline commit, available Tirion session ID, and actual test process exit code and signal. The public report omits prompts, model text, raw process output, and private traces or checkpoint contents. A refusal before the graph started has no Omega events.

`AgentWorkflowRunner.onCheckpoint` with `durability: 'sync'` optionally passes a detached, versioned record to the trusted caller, including the real Omega checkpoint, workflow identity, task policy, dispatch state and budget snapshot. The option makes Omega await the hook; it does **not** persist anything by itself. A sink error stops the run; it cannot undo a repair already dispatched. Checkpoint contents may include private prompts, paths and model output: use only a private sink with bounded I/O, never public logs. As in [cookbook 39](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow), checkpoints are between supersteps. A checkpoint before repair does not prove that repair was never dispatched. Phase 6 still needs durable dispatch claims, interrupted-process tests and a safe recovery policy. There is no resume, tool replay, or crash-durable deduplication today.

[Cookbook 46](https://github.com/future-agi/omega/tree/main/examples/cookbook/46-planner-solver-verifier-team) shows sequential handoffs, but its model verdict is advisory. [Recipe 50](https://github.com/future-agi/omega/tree/main/examples/cookbook/50-verified-task-tree-with-reviewer) uses `runVerifiedTaskTree` to accept a candidate only after an executed check; NightFix adopts that rule without the tree's retry/decomposition behavior, because repairing a checkout is a side effect. [Cookbook 52](https://github.com/future-agi/omega/tree/main/examples/cookbook/52-supervise-cli-subagents) illustrates bounded CLI delegation; NightFix retains its restricted Tirion adapter rather than registering a generic command or subagent tool.

**Isolation and limits.** Provide a small, private, ordinary Git checkout with trusted local Git metadata, no linked worktree, links, secrets, or concurrent writers. The verifier reads up to 4,096 entries, 8 MiB per file, and 64 MiB total, including `.git`. Snapshot checks compare final observable bytes, paths and modes, not transient writes, ACLs, alternate streams, or external effects; they are not a filesystem sandbox or a race-proof monitor. The per-file scope is a verification gate, not an OS write allowlist. An in-process workspace lock is not cross-process isolation. If `runTests` executes repository code, the host must supply an actual test runner with a deadline, cancellation, a separate restricted OS sandbox, no network or secrets, and no writes to the verified checkout. Never use an in-process or unrestricted test runner for untrusted code. Failures can leave partial edits; discard or inspect the checkout. Automated tests use the real Omega runtime, mocked model and Tirion boundaries, real fixture Git repositories, and the actual smoke verification process.

### Omega live smoke test (manual, outside Tirion)

Use a fresh disposable copy of the Phase 4 data-only discount fixture, **outside** the NightFix checkout. Start from the buggy baseline below with both files already committed in the disposable repository. This command does not use the Phase 3 `cart.mjs` demo or run code from the target checkout.

| File | Contents |
| --- | --- |
| `cart.json` | `{"discountPercent":0}` |
| `tests/cart-cases.json` | `[{"subtotal":100,"expected":90},{"subtotal":40,"expected":36}]` |

Start local Ollama with `qwen3.5:9b` available. Configure the trusted Tirion `ollama` profile as in Phase 3, then run from the NightFix project directory:

```powershell
$tirionExe = (Get-Command tirion.exe -CommandType Application -ErrorAction Stop).Source
$gitExe = (Get-Command git.exe -CommandType Application -ErrorAction Stop).Source
npm.cmd run smoke:omega -- "$tirionExe" "$gitExe" 'E:\Hackthon' 'E:\Hackthon\nightfix_omega_demo' --disposable
```

The smoke command can edit only `cart.json` for acceptance. It runs a bounded Node test suite from **outside** the disposable checkout; the checkout contributes only JSON data, not executable code. Exit `0` means independently verified, `1` means a rejected or failed run, `2` means invalid invocation, and `130` means cancellation (Ctrl+C). The smoke can make local model requests and leave partial edits. Do not run it in Tirion, reuse the fixture after an unsuccessful run without resetting it, or point it at your NightFix checkout.

## Phase 5A: SonarQube-backed repair

Phase 5A adds an opt-in local workflow without changing the default CLI or the data-only `smoke:omega`. A trusted scanner submits a baseline; NightFix reads and validates the actual MQR issue, then hands one eligible source file to the existing Qwen → restricted Tirion → independent verifier workflow. The new Omega `rescan` node runs only after the verifier passes. Acceptance requires a different successful CE task and analysis, the exact old issue marked `FIXED` by analysis, no unresolved replacement of that rule in the file, and an `OK` quality gate for that analysis. A missing issue, a scanner exit of zero, and a green gate are each insufficient. NightFix does not transition issues or change server configuration. Sol, Astra, scheduling, and Git publishing are not used.

### API and credential boundaries

All Web API calls are `GET` against the configured loopback origin. See the installed `/web_api`, the [official API reference](https://api-docs.sonarsource.com/content/server/openapi-spec-v1/apiissues/api_issues_search), and [token guidance](https://docs.sonarsource.com/sonarqube-server/user-guide/managing-tokens).

| Endpoint | Purpose |
| --- | --- |
| `/api/system/status` | Anonymous server readiness and version. |
| `/api/issues/search?components=<project>&p=<page>&ps=100` | Discover open/confirmed MAIN reliability issues; after rescan, look up the original `issues=<id>` and search for unresolved replacements by `rules=<rule>`. |
| `/api/ce/component?component=<project>` | Read the queue and current CE task. Match the exact task ID from the scanner receipt. This Browse endpoint avoids the Execute Analysis permission required by `/api/ce/task`. |
| `/api/project_analyses/search?project=<project>&p=1&ps=1` | Confirm the analysis is still current by ID, SCM revision and per-scan build marker, before and after issue checks. |
| `/api/qualitygates/project_status?analysisId=<id>` | Read the gate for the CE-confirmed analysis, not the project’s unqualified current gate. |

Create **two** credentials: a **User** token from a dedicated account with only **Browse** on `nightfix-target` for the Web API; and a **Project Analysis** token scoped to `nightfix-target` for `SONAR_TOKEN` in the scanner process. Anonymous project issue discovery returned HTTP 401 on the local installation. Do not give the Browse account Administer or Execute Analysis. Keep the credentials out of the checkout, arguments, ambient environment, scripts, and prompts. The smoke command prompts for them without echo after npm has started; paste each token at its prompt, not into a PowerShell command. Clear the clipboard if used. The library accepts tokens in memory; if loading from a secret manager or environment, clear the original environment variables before starting the workflow. Tokens/diagnostic payloads and raw subprocess output are omitted from receipts.

### Standalone Windows PowerShell 5.1 smoke

Do not run this inside Tirion. Start local SonarQube and Ollama, provision the trusted Tirion `ollama` profile for `qwen3.5:9b`, and install the pinned `@sonar/scan@5.1.0` globally from a trusted registry if not already installed. Start Docker Desktop in Linux-container mode (WSL 2) with the pinned image already present. Run from NightFix AI with dependencies installed and the committed seeded fixture in `E:\Hackthon\nightfix_sonar_demo`, not a copy of NightFix. Trust the resolved executables before running this command.

```powershell
Set-Location -LiteralPath 'E:\Hackthon\night_fix_ai'
$tirionExe = (Get-Command tirion.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$gitExe = (Get-Command git.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$dockerExe = (Get-Command docker.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$scanner = Join-Path ((npm.cmd root -g).Trim()) '@sonar\scan'
$image = 'node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202'
npm.cmd run smoke:sonar -- "$tirionExe" "$gitExe" "$scanner" "$dockerExe" "$image" --isolated-disposable
```

The Sonar smoke gives the Tirion repair step **300 seconds** by default. Set `$env:NIGHTFIX_REPAIR_TIMEOUT_SECONDS = '300'` before the command to pin it explicitly, or use another whole number from `1` to `600`. Invalid values fail before any preflight or token prompt. The same value sets Tirion’s `--timeout` and NightFix’s host deadline. A host timeout is reported as `omega.reason: "timeout"` under the existing Sonar `omega_failed` result; an early exit `143` alone does not establish a timeout because Tirion also uses it for termination. The ordinary repair adapter still defaults to 120 seconds, and the smoke still allows 12 model requests and 1 MiB of combined output.

The smoke sets `OLLAMA_NUM_CTX=32768` **only in the Tirion repair child**. The installed Tirion exposes this as the environment override for `provider_profiles.ollama.num_ctx` on the native Ollama API. No Ollama server setting or Tirion User setting is required, and the Omega planner is unaffected. To inspect the configured value without running a repair, set `OLLAMA_NUM_CTX` to `32768` in a temporary PowerShell session and run `tirion config show provider_profiles.ollama.num_ctx`. This checks configuration, not actual GPU placement or repair duration.

Paste the Browse User token and then the distinct Project Analysis token at the two hidden prompts. The verifier uses a private `desktop-linux` context pinned to the local Docker Desktop Linux named pipe; it does not read the operator's Docker configuration or inherit Docker endpoint/credential overrides. It checks the engine and local digest before dispatch, then binds only a freshly staged, SHA-256-checked copy of `src/checkout.mjs` and `tests/checkout.test.mjs`. The fixture test bytes are pinned (including line endings), and no additional entries are allowed in those two directories. The container runs the fixed `node --test tests/checkout.test.mjs` command with no network, a read-only root and bind, non-root identity, dropped capabilities and resource limits. Acceptance requires all three named cases, consistent TAP totals and a matching successful container exit, plus successful cleanup. The existing workspace, test, Git HEAD and index checks still apply. There is no host-test fallback.

The verifier explicitly removes only its own container and records cleanup. It writes private `recovery.json` before container creation; if removal cannot be confirmed, it fails closed and retains the scratch directory and recovery identity. After an interrupted run, inspect the unique name and `io.nightfix.verification` label on the local Desktop engine before removing that attempt and its scratch directory. Automatic restart recovery is not implemented. Docker isolation reduces exposure; it is not absolute, and the suite does not establish that arbitrary code is trustworthy. Use a trusted Docker Desktop installation and image, and keep the disposable fixture and scratch area free of concurrent writers.

The smoke command pins the exact authorized workspace, local origin, project, source allowlist and protected test file. Analysis uses fixed `src`/`tests` roots and isolated scanner scratch; Phase 5A rejects a checkout-level `sonar-project.properties`. The Windows npm shim is bypassed: the current Node executable launches the installed, version-checked scanner entry without a shell. A loopback relay pins the scanner protocol to the local Sonar server and refuses redirects and external provisioning URLs. This is not an OS egress sandbox for a compromised scanner, JRE or server plugin. Use trusted tools/server, no concurrent writes or analyses on the project, and an OS supervisor if process-tree confinement is needed. For scanner execution on Windows, NightFix can terminate only the directly launched scanner process. Snapshot and freshness checks are not atomic with respect to other processes or manual Sonar changes. The fixture and server are deliberately disposable and should have no secrets or custom executable analyzers. An existing or added `NOSONAR` marker blocks repair.

The JSON receipt contains the terminal result and any IDs, timings, local route, changed files and verification evidence that were obtained. Exit `0` is verified, `1` rejected/failed, `2` invalid arguments, and `130` cancelled. A failed run can leave partial edits and submitted analyses; inspect or reset the fixture manually. No candidate is committed or pushed.

## Phase 5B: adaptive collaboration in Omega

The library APIs `createSonarWorkflow` and `createNightFixWorkflow` accept an optional `advisory` policy. The CLI and existing smoke commands remain unchanged. Qwen (`ollama / qwen3.5:9b`) plans and repairs locally. The same Omega workflow can branch from its independent verifier to `advisory → reconcile → retry → retry_verifier`. The original Sonar rescan still requires the final candidate to pass independent verification, and success still requires a fresh analysis, the original issue fixed without replacement, and an `OK` gate.

To enable a consultation, the trusted application must provide all of the following:

1. A per-run `RoutingBudget` with `cloudEnabled: true`. For Astra (`chatgpt / gpt-6.3-astra`), set `architectEnabled: true` separately. Phase 5B does not substitute Sol for an architectural failure or Astra authorization denial.
2. `advisory.adapter` with the trusted native Tirion executable and dedicated canonical `isolationRoot` described above. Confirm transport retries and failover are disabled end to end before setting `advisory.transportRetriesDisabled: true`. This is a trusted operator attestation, not runtime inspection of the chat provider or gateway.
3. A trusted `advisory.classify` function. It receives the independent verification receipt, issue and attempt identity, baseline, suite, and changed file names. Return `routine`, `blocked` with a safety reason, or `complex`/`architectural` with a reviewed summary. A completed failed regression is eligible for classification; runner failures, signalled exits, timeouts, isolation failures, and scope violations are not. There is no automatic complexity classifier.
4. A trusted `advisory.authorize(proposal, signal)` callback that returns `true` only after explicit approval of the exact frozen proposal, including its issue, attempt, sanitized evidence, and selected recipient. The proposal contains the reviewed summary, in-scope relative file labels, and fixed verification facts. It excludes raw logs, credentials, source excerpts, test contents, and the absolute checkout path. The output of `classify` is still checked by the sanitization boundary; secret detection is heuristic and does not replace operator review.

Sol and Astra use the existing deny-all Tirion advisory adapter in a fresh isolation directory, with one model step and no schema retries. Malformed advice or uncertain provider failures stop cloud routing for the ledger; refusals and failures do not trigger an automatic local retry. Guidance can narrow, never broaden, the original Qwen plan's file set. Only source-edit hypotheses are shown to Qwen. Advisor-proposed tests or acceptance criteria do not change the actual test suite, scope, baseline, or Sonar policy.

Before the guided retry, the verifier rechecks the exact failed candidate, restores only its verified changed files from the captured original bytes, and rechecks the full original snapshot (including HEAD, index, protected tests and other paths). The retry checks that baseline again before dispatch. This is not a Git reset or a guarantee about the initial presence of untracked or modified files: use a clean, private disposable checkout without concurrent writers. A failed or interrupted restoration may require manual cleanup. The retry cannot itself trigger another consultation or retry.

Omega uses `workflowEdge` for the conditional branches and the original SDK `agent`/`tool` and Core workflow builders and runner for execution. Results include genuine Omega events and timings, separate repair and independent test receipts, the selected advisor and consultation outcome, and the consumed budget. Private checkpoint data carries serializable counters and receipts, not the exact approval or advisor output. No scheduler, durable reservation storage, restart recovery, or replay is implemented. Automated tests use real Omega orchestration with controlled model, Tirion, Docker-process and Sonar boundaries; they do not validate a live provider profile.

## Continuous integration

On pushes to `main`, GitHub Actions checks types, runs the unit tests with coverage, and builds with Node.js 24 on Ubuntu. The build job passes `coverage/lcov.info` to the SonarQube job, which uses GitHub OIDC for authentication and waits for the SonarQube Cloud quality gate. The SonarQube Cloud project must be set up for CI-based secretless analysis; no SonarQube token needs to be stored in GitHub.

## Logging

The logger writes readable terminal lines and appends one JSON object per line to `logs/nightfix.jsonl` by default. Each entry has a UTC ISO 8601 timestamp, level, component, and message; callers can add session and task IDs. The supported levels are INFO, WARN, ERROR, DEBUG, and SUCCESS.

Basic redaction masks values labeled with common credential fields, such as `password`, `api_key`, `token`, or `Authorization`, before either output. It does not detect arbitrary secrets, so never pass credentials to the logger. Logs are local and are not rotated automatically. Generated logs, compiled files, and dependencies are ignored by Git.
