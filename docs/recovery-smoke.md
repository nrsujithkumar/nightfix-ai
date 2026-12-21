# Phase 6: standalone pull-the-plug demonstration

Run these PowerShell commands **outside Tirion**. The commands use a fresh checkout and a separate SonarQube project. Do not point them at NightFix or the previously repaired `nightfix_sonar_demo`. The only commit below seeds the disposable fixture; no repair is committed, merged or pushed.

Prerequisites: Node.js 24, dependencies installed in NightFix, a trusted native Tirion with the restricted `ollama:qwen3.5:9b` profile, local Ollama with that model, local SonarQube at `http://localhost:9000`, `@sonar/scan@5.1.0` installed globally, and Docker Desktop in Linux-container mode with the image pinned in `docker-verifier.ts` already available locally. Provision a **new** local project `nightfix-phase6-recovery` with the JavaScript S1143 Reliability rule active, and no concurrent analysis writers. Have a dedicated Browse-only User token and a separate project-scoped analysis token. Both are entered at hidden prompts only. Do not put them in the shell environment or command history.

## Terminal A: create and authorize a new fixture, then start

Use a location whose ACL grants access only to the operator and trusted system administrators. If that is not how the parent directory is configured, set the new root's ACL before invoking the start command.

```powershell
Set-Location -LiteralPath 'E:\Hackthon\night_fix_ai'
$root = 'E:\Hackthon\NightFix-Phase6-Disposable'
$project = 'nightfix-phase6-recovery'
if (Test-Path -LiteralPath $root) { throw 'Use a new private root and a new SonarQube project; do not reuse an earlier demonstration.' }
$repo = Join-Path $root 'checkout'
New-Item -ItemType Directory -Path (Join-Path $repo 'src') -ErrorAction Stop | Out-Null
New-Item -ItemType Directory -Path (Join-Path $repo 'tests') -ErrorAction Stop | Out-Null
$src = @'
export function calculateTotal(price, quantity) {
  try { if (price < 0 || quantity <= 0) throw new RangeError(); }
  finally { return price < 0 || quantity <= 0 ? 0 : price * quantity; }
}
'@
$suite = @'
import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateTotal } from '../src/checkout.mjs';

test('calculates a valid order total', () => {
  assert.equal(calculateTotal(100, 3), 300);
});

test('rejects a negative price', () => {
  assert.throws(() => calculateTotal(-10, 2), RangeError);
});

test('rejects an invalid quantity', () => {
  assert.throws(() => calculateTotal(100, 0), RangeError);
});
'@
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText((Join-Path $repo 'src\checkout.mjs'), (($src -replace "`r`n", "`n").TrimEnd("`r", "`n") + "`n"), $utf8)
[IO.File]::WriteAllText((Join-Path $repo 'tests\checkout.test.mjs'), (($suite -replace "`r`n", "`n").TrimEnd("`r", "`n") + "`r`n"), $utf8)
$testHash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $repo 'tests\checkout.test.mjs')).Hash
if ($testHash -ne '554f17a28ec1aebaf50963723951342ad516b13bb7bc50e1f0eca7d4b5432420') { throw 'Fixture test bytes do not match the pinned hash.' }
$gitExe = (Get-Command git.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$tirionExe = (Get-Command tirion.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$dockerExe = (Get-Command docker.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$scanner = Join-Path ((npm.cmd root -g).Trim()) '@sonar\scan'
& $gitExe -C $repo init --initial-branch=main
if ($LASTEXITCODE) { throw 'git init failed' }
& $gitExe -C $repo config core.autocrlf false
if ($LASTEXITCODE) { throw 'git config failed' }
& $gitExe -C $repo add -- src/checkout.mjs tests/checkout.test.mjs
if ($LASTEXITCODE) { throw 'git add failed' }
& $gitExe -C $repo -c user.name=NightFixFixture -c user.email=nightfix-fixture@example.invalid -c commit.gpgSign=false commit -m 'Seed disposable recovery fixture'
if ($LASTEXITCODE) { throw 'fixture commit failed' }
$targetArgs = @($repo, $project, $tirionExe, $gitExe, $scanner, $dockerExe, '--isolated-disposable')
npm.cmd run smoke:recovery -- start "$root" @targetArgs --pause-after-plan
```

Enter the Browse token and then the analysis token. Wait for JSON with `action: "waiting_for_operator"`, `boundary: "validated_plan_before_repair"`, the durable `runId`, worker `pid`, real Omega `checkpointId`, and `superstep`. At this barrier the baseline analysis and validated plan are durable, but no repair is dispatched. The pause cancels after ten minutes if left alone; it does not cause a crash. Do not interrupt the process before this marker if you want to demonstrate a successful resume.

## Terminal B: inspect and kill the actual worker

```powershell
Set-Location -LiteralPath 'E:\Hackthon\night_fix_ai'
$root = 'E:\Hackthon\NightFix-Phase6-Disposable'
$runs = npm.cmd --silent run smoke:recovery -- list "$root" | Out-String | ConvertFrom-Json
$running = @($runs | Where-Object { $_.status -eq 'running' -and $_.active })
if ($running.Count -ne 1) { throw 'Expected exactly one active run in the fresh root.' }
$runId = $running[0].id
$workerPid = [int]$running[0].ownerPid
npm.cmd --silent run smoke:recovery -- status "$root" "$runId"
```

Confirm that the run ID and PID match Terminal A's marker, `completed` contains `planner` but not `repair`, and the printed checkpoint has `nextNodeIds: ["repair"]`. Then terminate the worker itself, not the npm wrapper:

```powershell
Stop-Process -Id $workerPid -Force -ErrorAction Stop
Wait-Process -Id $workerPid -Timeout 10 -ErrorAction SilentlyContinue
npm.cmd --silent run smoke:recovery -- status "$root" "$runId"
$runId
```

Before resuming, expect `active: false` and `interruptionAwaitingRecovery: true`, not a fabricated interruption event. Do not use Ctrl+C for this demonstration; that exercises graceful cancellation instead.

## Terminal A: resume with the same authorized target

```powershell
$runId = Read-Host 'Paste the run ID printed by Terminal B'
npm.cmd run smoke:recovery -- resume "$root" "$runId" @targetArgs
npm.cmd --silent run smoke:recovery -- status "$root" "$runId"
npm.cmd --silent run smoke:recovery -- list "$root"
& $gitExe -C $repo status --short
& $gitExe -C $repo rev-parse HEAD
```

Re-enter the two credentials. A successful recovery keeps the NightFix run and attempt IDs, records the previous PID in `interruption_detected`, emits `skipped_completed` for the baseline scan and plan, and records `omega_native_resume_succeeded` for this boundary. Expect one local repair reservation, a Docker verification receipt with exit code zero and successful cleanup, a **different** post-repair CE task/analysis, then `final_verification` and `verified`. Git HEAD should still be the seed commit, with only the proposed source edit left uncommitted. These are acceptance criteria, not a claim that the live test was already run or will always verify the candidate.

Exit codes: `0` verified (or status/list read successfully), `1` failed/rejected, `2` invalid arguments, `3` quarantine, `130` cancelled. Retain the private `.nightfix-recovery` data; do not publish it. If quarantined, do not resume it, rerun against its checkout or project with a second store, or delete claims. Check the recorded process IDs and descendants, the disposable checkout, Docker ownership, and the SonarQube project manually. For a workspace quarantine, look for the classified cause in the `reconciliation` events; `workspace_reconciliation_failed` is the terminal category. The `status`/`list` views are safe to share only where the run, process and Sonar IDs themselves can be disclosed.

A scanner can leave an inert JGit file-store probe under `.git`. Recovery recognizes only matching new probes observed around a completed scan and checks that they stay unchanged. This does not permit staged changes, index locks, or edits to any other Git metadata. For another live demonstration, provision a fresh private root, checkout, and local SonarQube project; leave the old run and checkout intact.
