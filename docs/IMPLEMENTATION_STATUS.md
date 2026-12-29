# Buildicy Implementation Status & UI Alignment

## Summary
- **Production Build (`npm run build`):** PASS (`tsc -b && vite build`)
- **Automated Tests (`npm test`):** Verified across local in-memory and mocked provider suites (including workflow timeout/retry idempotency and offline Scrapfly DNS stub).
- **Cloudflare Worker Compatibility:** `wrangler.toml` enables `compatibility_flags = ["nodejs_compat"]` for `node:crypto` usage in `worker/src/email-channel.ts`.
- **Admin Portal (`BackOffice.tsx`):** 14 navigation tabs covering Overview, Workspaces & Packages, Business DNA Approval, DFY Funnel Publisher, Campaigns, AI Agents Center (all 8 agents + diagnostic runner + traces), Automation Center, AI Model & Rules, Leads & Handover, Bookings & Recovery, Integrations Status, Client Change Queue, Usage/Billing/Roles, and System & Webhook Logs.
- **Client Portal (`ClientPortal.tsx`):** 14 navigation tabs covering Overview, Business DNA (including optional `conversion_objective` in Step 1), Connections (`IntegrationHub` + Tracking Pixel + Calendar/Email status), Funnels (create, publish/deactivate, preview), Campaigns (inbound/outbound + mandatory approval + duplicate-safe `email`/`whatsapp` dispatch), Leads (AI Score, AI Qualify, Handover, Resume AI, Follow-up Tasks), Conversations (`WhatsAppChatPanel`), Bookings (internal availability, Mode B manual request modal, Confirm, Attended, Cancel, server-verified `NO_SHOW` Recovery), Follow-ups & Recovery, AI Journey (with 3-question Sales Operator Summary), Analytics (Persisted Conversion Intelligence), Request Changes, Notifications, and Team & Settings.

## ENTRO Alignment (Current State)
- **Conversion Objective:** Stored in Business DNA (`business_profile.conversion_objective`), editable in Step 1, displayed in Journey, and injected into `conversation-assistant`, `follow-up-strategy`, and `funnel-strategy` prompts.
- **Sales Operator Summary:** Uses recorded workspace data; excludes `cancelled` tasks from Needs Action, avoids double-counting workflows + leads in In Progress, and separates `confirmed` from `completed` appointments.
- **Safeguards & Dispatch:** Fail-closed channel consent, opt-out & suppression checks (covering both campaign and non-campaign direct `email_dispatch`/`whatsapp_dispatch` jobs, with regression tests), server-verified `NO_SHOW` recovery (plus active-booking check), outbound campaigns constrained to `email` and `whatsapp`, and qualified enquiries wired to `scheduleAction()` follow-up with retry-safe idempotency keys and `executionId` linkage.
- **Workflow Reliability:** Step timeouts abort via `AbortController`/`AbortSignal` passed into `runSingleStep()`, clear timer handles in `finally`, clear locks on timeout/retry, skip completed steps on retry for idempotency, and support **crash lease recovery** (expired lock pickup and step resume — not crash prediction).

## Known Boundaries & Open Live Verification
- **External Calendar Sync:** Google Calendar and Calendly links in `IntegrationHub` represent Composio OAuth connections (`OAuth Connected`), not active booking sync. `calendar-routes.ts` explicitly reports `connected: false` and `sync_active: false`; internal availability remains active.
- **Inbound Social Webhooks:** Meta Lead Ads, Instagram, and Messenger inbound webhooks are not yet implemented.
- **Live Services / E2E:** Production/Staging end-to-end verification (clean Business DNA, rotated credentials, 2-workspace cross-tenant check, live WhatsApp/email opt-out, duplicate webhook replay, pending booking) remains an operational step before enabling `ENABLE_BACKGROUND_DISPATCH=true` in Staging.
- **Browser E2E (Chrome DevTools):** Not verified in this local offline environment.
