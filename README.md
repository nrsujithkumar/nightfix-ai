# NightFix AI

Phase 2 is a backend foundation: a strict TypeScript CLI and a reusable logger. The CLI prints a startup message and exits. It does not run maintenance tasks or connect to external services.

## Run locally

Use Node.js 24 and PowerShell. From the project directory:

| Command | What it does |
| --- | --- |
| `npm.cmd ci` | Install the development dependencies from the lockfile. |
| `npm.cmd run dev` | Run the CLI directly from TypeScript. |
| `npm.cmd run typecheck` | Check the source and tests without generating JavaScript. |
| `npm.cmd test` | Run the logger tests with Node's test runner. |
| `npm.cmd run test:coverage` | Run the same tests with coverage and write `coverage/lcov.info`. |
| `npm.cmd run build` | Compile the CLI and logger into `dist/`. |
| `npm.cmd start` | Run the compiled CLI after building it. |

## Continuous integration

On pushes to `main`, GitHub Actions checks types, runs the unit tests with coverage, and builds with Node.js 24 on Ubuntu. The build job passes `coverage/lcov.info` to the SonarQube job, which uses GitHub OIDC for authentication and waits for the SonarQube Cloud quality gate. The SonarQube Cloud project must be set up for CI-based secretless analysis; no SonarQube token needs to be stored in GitHub.

## Logging

The logger writes readable terminal lines and appends one JSON object per line to `logs/nightfix.jsonl` by default. Each entry has a UTC ISO 8601 timestamp, level, component, and message; callers can add session and task IDs. The supported levels are INFO, WARN, ERROR, DEBUG, and SUCCESS.

Basic redaction masks values labeled with common credential fields, such as `password`, `api_key`, `token`, or `Authorization`, before either output. It does not detect arbitrary secrets, so never pass credentials to the logger. Logs are local and are not rotated automatically. Generated logs, compiled files, and dependencies are ignored by Git.
