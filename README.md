# EmailTool: Sales Agent

A sales email agent for Knowlarity. It:

- **Writes templates** from your company values, products and proof points (Claude on Vertex AI generates 2–5 variants per goal, region, language and tone).
- **Sends emails** one by one from each user's own Gmail, with merge fields (`{{first_name}}`, `{{company}}`, `{{cta}}`).
- **Tracks** every send, link click for each recipient, approximate opens, and replies (by checking the Gmail thread).

It runs on **Google Cloud Run**. Data lives in **Firestore**, and only people with an allowed Google account (by default `@knowlarity.com`) can sign in.

## Architecture

```
Browser ──> Cloud Run (Node/Express, public/index.html)
              ├── Google sign-in (OAuth) ── Gmail API: send + read headers (for replies)
              ├── Firestore: company profile, templates, sends, links, users
              ├── Vertex AI: Claude writes templates
              └── /r/<id> click redirect, /o/<id>.gif open pixel (public)
```

| Path | Purpose |
|---|---|
| `server/index.js` | API, sign-in, Gmail, Vertex AI, tracking endpoints |
| `server/lib.js` | Email building, MIME, tracking links, encryption, prompts (unit-tested) |
| `public/index.html` | The app UI |
| `seed/` | Starting company profile and 3 templates, loaded on first start |
| `deploy.sh` | One-command deploy for Cloud Shell |
| `app/` | The earlier Claude-artifact version (runs inside Claude only) |

## Deploy (about 15 minutes, once)

### 1. Pick or create a Google Cloud project
Billing must be on. Note the project ID.

### 2. Enable Claude in Vertex AI
Go to Vertex AI → **Model Garden** and search "Claude". Open **Claude Sonnet** (or the model you set in `CLAUDE_MODEL`) and click **Enable**. Accept Anthropic's terms.

### 3. Set up the OAuth consent screen
Go to **APIs & Services → OAuth consent screen** (Google Auth Platform):
- **User type: Internal.** Only your Workspace users can sign in, and Google doesn't need to review the app.
- App name: `Sales Agent`, plus a support email.
- Scopes: `openid`, `email`, `profile`, `gmail.send`, `gmail.metadata`.

### 4. Create the OAuth client
Go to **APIs & Services → Credentials → Create credentials → OAuth client ID**:
- Type: **Web application**
- Leave redirect URIs empty for now. The deploy script prints the one to add.
- Copy the **Client ID** and **Client secret**.

### 5. Run the deploy script in Cloud Shell
```bash
git clone https://github.com/pkathuria0608-svg/EmailTool.git && cd EmailTool
PROJECT_ID=your-project-id ./deploy.sh
```
The script enables the APIs, creates Firestore (Mumbai, `asia-south1`), a service account, and secrets. It asks for the OAuth client ID and secret (stored in Secret Manager), then deploys to Cloud Run.

### 6. Add the redirect URI
The script prints a line like `https://sales-agent-xxxx.asia-south1.run.app/auth/callback`. Add it under your OAuth client's **Authorized redirect URIs** and save. Then open the app URL and sign in.

### Options
```bash
ALLOWED_DOMAIN=knowlarity.com,gupshup.io    # domains allowed to sign in ('*' = any Google account)
ALLOWED_EMAILS=partner@gmail.com             # extra individual addresses
REGION=asia-south1                           # Cloud Run + Firestore region
CLAUDE_MODEL=claude-sonnet-5-5               # any Claude model enabled in Model Garden
VERTEX_REGION=global                         # or e.g. us-east5 if the model isn't on global
RESET_OAUTH=1                                # re-enter OAuth client ID/secret
```
To update after code changes, `git pull && ./deploy.sh` again.

## How tracking works

- **Clicks:** every link in every email is rewritten to `https://<app>/r/<random-id>`. That page records the click and redirects to the real URL with UTM tags. Each recipient gets their own link IDs, so you can see who clicked what. Some corporate security scanners open links automatically, so a click within seconds of sending may be a bot.
- **Opens (optional, approximate):** a 1×1 image at `/o/<send-id>.gif`. Gmail loads images through a proxy and Apple Mail pre-loads them, so treat opens as a trend, not proof.
- **Replies:** "Check my replies" reads the headers of each sent thread in *your* Gmail. It needs the `gmail.metadata` scope and never reads message bodies.
- No email addresses go into URLs. Links carry only random IDs.

## Security notes

- Gmail refresh tokens are encrypted (AES-256-GCM) in Firestore with a key derived from `SESSION_SECRET` in Secret Manager. Rotating that secret signs everyone out of Gmail, and they simply sign in again.
- The API requires a signed-in, allowed user. Requests that change data need a custom header, which blocks cross-site form posts.
- The redirect endpoint only redirects to URLs stored at send time, so it can't be used as an open redirect.

## Local development

```bash
npm install
gcloud auth application-default login          # Firestore + Vertex AI as you
export GOOGLE_CLOUD_PROJECT=your-project-id ALLOWED_DOMAIN=knowlarity.com \
  OAUTH_CLIENT_ID=... OAUTH_CLIENT_SECRET=... BASE_URL=http://localhost:8080
npm run dev                                     # add http://localhost:8080/auth/callback to the OAuth client
npm test
```

## Limits

- Gmail allows about 2,000 sends a day per Workspace user. The UI sends at most 200 per batch, about one per second.
- When a send's outcome is unclear (for example, a Gmail timeout), it's logged as `unclear`. Check Gmail Sent before resending.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Deploy fails with a Cloud Build permission error | Grant the default compute service account `roles/run.builder` (or `roles/cloudbuild.builds.builder`), then re-run. |
| "Model not enabled" when generating | Enable the model in Model Garden, or set `VERTEX_REGION=us-east5` and redeploy. |
| `redirect_uri_mismatch` on sign-in | Add the exact `/auth/callback` URL that `deploy.sh` printed to the OAuth client. |
| "Gmail access expired" | Sign out and sign in again. |
