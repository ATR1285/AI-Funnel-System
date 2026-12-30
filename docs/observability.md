# Local observability debugger

Use Node 24 for the local API and web server. Keep DEMO_MODE=true in .env.development. Set OBS_PASSWORD in the ignored .env.observability file and run npm run dev. The API listens on localhost. Open /login, select Observability Debugger above the sign-in card, and unlock the console. Lock and exit invalidates the session. Sessions expire in one hour and on API restart.

This is a local Node developer tool. Cloudflare deployments do not mount it. Do not expose the development server to the internet. The shared password only protects the local console. Use a unique secret when sharing a machine.

## What runs

- Pipelines executes the existing LangGraph lead, onboarding or recovery graph. For a lead test, expectedNextStep is optional. A mismatch fails the run. Use the trace to inspect policy decisions. Conditional branches that did not execute have no payload.
- Individual agents uses the same eight agent runners. Rules such as booking can execute without an AI call. The AI provider is read from the server configuration, including provider settings from .env in local demo mode. The debugger never sends a simulated model response. Existing application fallback output is marked separately.
- Website extraction fetches a public site, validates usable content, runs business analysis, builds and evaluates temporary Business DNA, then runs funnel strategy. A failed fetch or invalid analysis stops the chain.
- Supply synthetic inputs only. An optional dna object follows businessDnaSchema. The sandbox constructs its own workspace identifier. The default profile is a test fixture. No debugger run writes leads, appointments, or approved DNA into the application database.
- Module tests runs one repository test file at a time in a child process without inherited application credentials. It reports TAP results including skips. These tests may use fixtures and mocks. Only trusted local source code should be run. A passing suite does not establish live provider availability.
- External actions sends a real HTTPS POST to a dedicated test receiver. Configure OBS_SANDBOX_EMAIL_URL, OBS_SANDBOX_WHATSAPP_URL, OBS_SANDBOX_CALENDAR_URL or OBS_SANDBOX_WEBHOOK_URL in .env.observability. Each receiver must be configured to route the JSON fields action, message, traceId and sandbox to a fixed test account. The trace ID is sent as Idempotency-Key. No recipient or endpoint can be supplied in the browser. A 2xx response shows receiver acceptance only. Agent runs themselves do not dispatch messages.
- Application logs records API metadata and agent timings continuously while the debugger-enabled API runs. Debugger calls are excluded. Request bodies, response bodies and customer workspace data are excluded from the application feed. Only sandbox traces store payloads. Structured secrets, contact fields, email addresses and phone patterns are masked. Do not enter sensitive free text.

## Storage and verification

The local SQLite observability_runs table is stored in the OS temporary directory under .buildicy/observability.sqlite, outside Vite's project root. Runs contain ordered steps and their input and output snapshots. History is filtered to seven days and cleaned every minute while running and on startup. OS temporary file cleanup may shorten retention.

To enable the optional Supabase copy, apply supabase/migrations/202612300001_observability.sql to the intended AI Funnel System database with pg_cron enabled. Set OBS_SUPABASE_URL and OBS_SUPABASE_SERVICE_ROLE_KEY on the API only and restart. The dashboard reads local history. Completed runs are mirrored asynchronously on a best-effort basis. The indicator reports the most recent write and there is no automatic backfill.

For the same Supabase project as the application, set OBS_USE_PROJECT_SUPABASE=true in .env.observability instead of duplicating credentials. The server reads only the URL and service role key from .env for the mirror. Explicit OBS_SUPABASE settings override this option. Debug runs never execute SQL migrations.

Run node --import tsx --test tests/observability.test.ts to check access, isolation, redaction, recording and expiry.
