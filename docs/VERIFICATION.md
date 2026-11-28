# ClientCast verification report

Written for 1.1.0; later releases add tests (52 service tests as of 1.2.1) without removing any.

Date: 2026-10-17. Machine: Apple Silicon (arm64), macOS 26.6.2, Command Line Tools only (Swift 6.3.3), Node 24.20.0, OBS 32.2.2 with obs-websocket 5.7.4, Google Chrome installed.

## What was checked with mocks (isolated data dirs, no real account, no real recordings touched)

`npm test` — 42 tests, all passing (includes an independent code-review pass whose six fixes have regression tests: resumable legacy import, short-read handling, path dedup against removed local copies, log redaction, OAuth loopback shutdown). Mock OBS (obs-websocket v5 over `ws`) and an in-memory mock of the Drive v3 upload/metadata/token endpoints.

| Requirement | Test(s) |
|---|---|
| StopRecord acknowledges before STOPPED and before the file is finished; no job, fingerprint or upload before the definitive STOPPED event; fingerprint only after 2 s of unchanged size and mtime | `sessions.test.js` "StopRecord acknowledgement does not enqueue…" |
| A file that keeps changing times out safely (bounded poll), is retried, retained, never uploaded; later edits never reset an established fingerprint | `sessions.test.js` "a file that never stabilizes…", first test (attention state keeps baseline); `stabilize.test.js`; `fingerprint.test.js` |
| Original routing survives client edits, selection changes, split files (first segment inferred, flagged), RPC path not treated as a segment | `sessions.test.js` "routing snapshot survives…" |
| Disconnect / reconnect: previous session archived as uncertain with its snapshot; live recording not assigned a client; unknown recordings require assignment; assignment immutable; recovery restores the original snapshot | `sessions.test.js` "disconnect and reconnect…" |
| Events arriving during connection initialization are serialized behind reconcile and create an unassigned recording instead of guessing | `sessions.test.js` "a STOPPED event arriving while the connection initializes…" |
| Recovery selection cannot clear or touch a newer live session; symlinks rejected | `sessions.test.js` "recovery selection cannot touch…" |
| Resumable upload in 256 KiB test chunks (8 MiB in production), verified against size, md5, parent folder and trash state; local copy kept | `upload.test.js` happy path |
| Interrupted upload resumes from acknowledged bytes, one session, bytes identical | `upload.test.js` "an interrupted upload resumes…" |
| Expired session restarts with the same reserved ID; exactly one Drive file | `upload.test.js` "an expired session restarts safely…" |
| Lost final response: retry asks Drive first, nothing re-sent, no duplicate | `upload.test.js` lost-final-response and adopt-existing tests |
| Wrong folder, size, checksum, trashed remote, modified local file (same size and mtime), symlink swap all prevent cleanup; manual Remove re-verifies remote; automatic cleanup only after verification and only when opted in | `upload.test.js` verify + cleanup tests |
| Expired access token refreshed on 401; transient errors backed off with bounded retries; non-retryable errors fail fast and keep the file | `upload.test.js` refresh/backoff and folder-gone tests |
| Credentials file input survives live state updates before, during and after the native picker, through cancel and reopen; dirty fields preserved; import posts the chosen file | `ui.test.js` (jsdom) |
| Copy link present in Recent recordings and Uploads beside Open in Drive, copies the exact stored URL with query and resource key, reports success only on success and errors truthfully; native bridge path and `navigator.clipboard` path | `ui.test.js`; `mac` ClientCastKit tests for bridge rejection of subframes, wrong origin/port/scheme, malformed payloads, non-Drive and look-alike URLs; pasteboard write/readback on an isolated named pasteboard |
| Local request protections: token cookie required, exact Origin for mutations, Sec-Fetch-Site, Host check, JSON-only bodies, body size cap, static whitelist, CSP; bootstrap links one-time and expiring; OAuth loopback rejects wrong state without consuming the flow, PKCE S256 verifier sent, refresh and invalid_grant handling | `security.test.js` |
| Service exits when the parent closes stdin or disappears; duplicate service refuses to start; restart preserves settings, OBS config and queued jobs; no secrets in logs | `lifecycle.test.js` |
| One-time import of the 1.0.x data layout; legacy files untouched; nothing auto-resumed | `migrate.test.js` |

`npm run test:swift` — 27 checks in `ClientCastKitTests` (bridge validation, pasteboard, service line parsing, navigation policy), all passing.

`npm run test:integration` — 2 tests against the real built app with an isolated data dir, both passing: closing the window (test-control signal) keeps the service running, reopening reuses the same service, SIGKILL of the shell ends the service, relaunch preserves preferences, graceful quit stops both and cleans the runtime file, a second shell instance exits without disturbing the first.

Known limits of the automated coverage: no automated test drives a real OBS recording or a real Drive upload; the WKWebView content itself is verified by the shell's "Web UI loaded" log line and by browser-mode QA, not by an in-WebView DOM test.

## Checked against a real OBS and Google Drive (2026-10-17)

- Upgrade from a 1.0.x install: the one-time import brought over its client, upload history, OAuth client and refresh token, recorded what it did in `migration.json`, and left the legacy files byte-for-byte untouched.
- Live state after launch: OBS connected (OBS 32.2.2 / obs-websocket 5.7.4), Drive connected with the account email shown, all six setup checklist items green. Record, Uploads, Clients and Settings were inspected in the app window and in a browser tab opened through a one-time link.
- A real recording of about 11 minutes (230 MB `.mov`), started from OBS. Midway, the OBS WebSocket connection dropped for 68 seconds and came back while OBS kept recording. As designed, ClientCast archived the original session as uncertain and held the live recording for assignment instead of guessing its client.
- After stopping, the recording showed as Needs client, was assigned, and went Waiting for file → Uploading (8 MiB chunks, about 2 min 40 s) → Verifying → **Verified**: Drive's size and MD5 matched the local fingerprint, the parent folder matched, not trashed. The local file was kept (cleanup off).

## Remaining blockers and honest caveats

- Signing: ad-hoc only. Gatekeeper will warn on another Mac; right-click → Open, or remove the quarantine attribute. Not notarized; no paid signing was used.
- Architecture: arm64 only. Intel untested and not claimed.
- Transcripts: the Drive API exposes no transcript, so there is no Copy transcript control; the Settings page states this.
- Scope: full `drive` scope is required for pasted folders; the app is unverified with Google, so sign-in shows the unverified-app warning. If the OAuth consent screen is still in Testing status, refresh tokens expire after 7 days; set it to In production.
- Split recordings: obs-websocket only reports the new file on a split, so the first segment's path is inferred from the record directory and flagged in Uploads.
- Imported 1.0.x records are history; nothing from them is resumed automatically.
