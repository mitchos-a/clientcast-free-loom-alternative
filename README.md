# ClientCast

A small Mac app for recording client screenshares. Pick a client, record in OBS, press **Stop and upload**, and the
finished video lands in that client's Google Drive folder, checked against Drive's own size and checksum, with a
share link ready to copy.

![The ClientCast Record page with a client selected and an upload in progress](docs/screenshot.jpg)

Everything runs on your Mac. There is no server and no account other than your own Google Drive: the app talks to
OBS on your machine and to the Google Drive API with an OAuth client you create yourself. Your local recording is
kept unless you opt in to cleanup.

- **Routing that can't drift.** The client, folder and cleanup choice are locked in when a recording starts. Editing
  a client or switching the selector mid-recording never reroutes a video.
- **Uploads you can trust.** 8 MiB resumable chunks straight into the client folder. Interrupted uploads resume from
  the bytes Drive acknowledged, expired sessions restart without creating a duplicate, and a lost final response is
  checked against Drive before anything is re-sent. An upload shows **Verified** only when Drive reports the same
  size and MD5, the right parent folder, and not trashed.
- **Named videos.** Give a video a name before or during recording (or leave it blank to use the client name). The
  date and time are added, and recent names are offered as "Part 2", "Part 3" chips.
- **Works with OBS as you have it.** ClientCast only sends Start and Stop. Your scenes, output format and recording
  folder are untouched, and recordings started or stopped from OBS itself are picked up too.

Requirements: Apple Silicon Mac, macOS 13 or later, [OBS Studio](https://obsproject.com) 28+ (which includes
obs-websocket 5), and a Google account. Tested on macOS 26 and 27. Intel Macs are untested.

## Install

1. Download `ClientCast-<version>-arm64.zip` from the [latest release](https://github.com/mitchos-a/clientcast/releases/latest),
   unzip it and move `ClientCast.app` to `/Applications`.
2. The app is ad-hoc signed, not notarized, so macOS blocks the first launch. Either right-click the app → **Open** →
   **Open**, or run `xattr -d com.apple.quarantine /Applications/ClientCast.app` once. It opens normally after that.
3. The app opens on its window with a setup checklist under **Settings**.

Or build it yourself from source (see [Development](#development)).

## Setup (one time, about 10 minutes)

### OBS

In OBS open **Tools → WebSocket Server Settings**, tick **Enable WebSocket server** and keep authentication on. Then
in ClientCast Settings press **Use OBS's saved settings**: it reads the port and password from OBS's own config file
(`~/Library/Application Support/obs-studio/plugin_config/obs-websocket/config.json`). You can also type them in.

### Google Drive

ClientCast uses an OAuth client that you own, so no third party ever sees your Drive.

1. In the [Google Cloud Console](https://console.cloud.google.com), create a project (or pick one) and enable the
   **Google Drive API**.
2. Under **OAuth consent screen**, fill in the basics and set the publishing status to **In production**. Apps left
   in *Testing* get refresh tokens that expire after 7 days, which would make you sign in again every week.
3. Under **Credentials → Create credentials → OAuth client ID**, choose **Desktop app** and download the JSON.
4. In ClientCast Settings, import that JSON and press **Connect Google Drive**. Finish the sign-in in your browser.
   Google warns that the app is unverified, because it is your private client: choose **Advanced → Go to …**. The
   connected account's email then shows in the sidebar.

ClientCast asks for the full Drive scope (`https://www.googleapis.com/auth/drive`) because it uploads into folders
that already exist, which the narrower `drive.file` scope can't do. The client secret and tokens stay on your Mac in
owner-only files.

### Clients

**Clients → Add client**: a name and the link to its Drive folder. **Verify folder** checks that your account can
add files there; My Drive folders, folders shared with you and shared drives all work.

## Recording

1. On **Record**, choose the client, optionally name the video, and press **Start recording** (or start recording
   in OBS: it goes to the client selected at that moment).
2. The client selector locks while recording. You can still rename the video.
3. Press **Stop and upload** (or stop in OBS). ClientCast waits for OBS to report the recording definitively stopped
   and for the file to stop changing, fingerprints it, and uploads it.
4. When it shows **Verified**, use **Open in Drive** or the copy-link button, on Record or under **Uploads**.

Recordings that started before ClientCast connected, or with no client selected, wait under **Uploads** for you to
assign a client. If the OBS connection drops mid-recording, the session is kept for recovery into its original
client instead of being guessed.

**Cleanup** is off by default. Turned on in Settings, it applies to recordings started afterwards, and ClientCast
re-checks the Drive file and the local file's identity and checksum right before deleting anything. The manual
**Remove local copy** does the same check.

**Transcripts** aren't offered: the Drive API doesn't expose the transcripts Drive generates for videos, so they're
only visible in the Drive player.

**Browser mode:** Settings → **Open in Chrome** gives a one-time link (valid 60 seconds) that opens the same UI in a
browser tab.

## How it's built

| Part | Where | Role |
|---|---|---|
| Mac shell | `mac/` (Swift, AppKit + WKWebView) | Dock icon, menu bar item, window, native clipboard and file-picker bridges, supervises the service |
| Service | `service/` (Node, no runtime dependencies) | obs-websocket v5 client, recording sessions, persisted upload queue, Drive resumable uploads, OAuth with PKCE, the web UI |
| Tests | `tests/`, `mac/Sources/ClientCastKitTests` | Mock OBS and mock Drive, security checks, jsdom UI checks, app lifecycle |
| Packaging | `scripts/build-app.sh` | Bundles the Swift binary, a Node runtime and the service into `dist/ClientCast.app` and a ZIP |

The service listens only on `127.0.0.1` on a random port. Every API call needs a per-launch token (an HttpOnly cookie
the shell sets), changes also need an exact-match `Origin`, and the page runs under a strict Content Security Policy.
Settings, credentials, tokens, the upload queue and logs live in `~/Library/Application Support/ClientCast/` with
owner-only permissions, never in the app bundle. Logs redact secrets before writing.

## Development

Needs Node 22+ and the Xcode Command Line Tools (`xcode-select --install`).

```bash
npm install                 # dev dependencies only (ws, jsdom) for the test mocks
npm test                    # service tests with mock OBS and mock Drive
npm run test:swift          # ClientCastKit tests (bridge validation, pasteboard, protocol parsing)
npm run build:app           # dist/ClientCast.app + ZIP
npm run test:integration    # launches the built app with an isolated data folder
npm run dev                 # service only, prints a one-time browser link
bash scripts/dev-app.sh     # Swift shell from source against ./service
```

The build bundles the `node` on your PATH (or `CLIENTCAST_NODE`). It must be a self-contained build, such as the one
from nodejs.org or nvm; Homebrew's node links to Homebrew libraries and the build refuses it. Set
`CLIENTCAST_DATA_DIR` to point any of these at an isolated folder so your real data is never touched.

`docs/VERIFICATION.md` records what the test suites cover and what was checked with a real OBS recording and Drive
upload.

## Limits

- Not notarized and not verified by Google: both are fine for personal use and would be separate projects for public
  distribution.
- One upload at a time, after the recording finishes, so keep enough free disk space for your recordings.
- On a split recording, obs-websocket reports only the new file, so the first segment's path is inferred from the
  recording folder and flagged under Uploads.
- Earlier private builds (1.0.x) stored data differently. On first start, ClientCast imports that data once and leaves
  the old files untouched. Don't run an old and a new build at the same time, or both would upload the same recording.

## License

MIT. See [LICENSE](LICENSE). OBS Studio and Google Drive are trademarks of their respective owners; this project is
not affiliated with either.
