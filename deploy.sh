#!/usr/bin/env bash
# Deploy Sales Agent to Google Cloud Run. Run from the repo root in Cloud Shell:
#   PROJECT_ID=my-project ./deploy.sh
# Optional overrides: REGION, SERVICE, ALLOWED_DOMAIN, ALLOWED_EMAILS, CLAUDE_MODEL, VERTEX_REGION
# Safe to re-run: it updates what already exists.
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null || true)}"
REGION="${REGION:-asia-south1}"                 # Mumbai
SERVICE="${SERVICE:-sales-agent}"
ALLOWED_DOMAIN="${ALLOWED_DOMAIN:-knowlarity.com}"   # use * to allow any Google account
ALLOWED_EMAILS="${ALLOWED_EMAILS:-}"            # comma-separated extra addresses
CLAUDE_MODEL="${CLAUDE_MODEL:-claude-sonnet-5-5}"
VERTEX_REGION="${VERTEX_REGION:-global}"
SA_NAME="${SERVICE}-sa"
SA="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

[[ -z "$PROJECT_ID" ]] && { echo "Set PROJECT_ID, e.g. PROJECT_ID=my-project ./deploy.sh"; exit 1; }
[[ -f package-lock.json ]] || { echo "Run this from the repo root."; exit 1; }
echo "==> Project $PROJECT_ID, region $REGION, service $SERVICE"
gcloud config set project "$PROJECT_ID" >/dev/null

echo "==> Enabling APIs (first run takes a minute)"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  firestore.googleapis.com secretmanager.googleapis.com aiplatform.googleapis.com gmail.googleapis.com

echo "==> Firestore"
if ! gcloud firestore databases describe --database='(default)' >/dev/null 2>&1; then
  gcloud firestore databases create --database='(default)' --location="$REGION" --type=firestore-native
fi

echo "==> Service account"
gcloud iam service-accounts describe "$SA" >/dev/null 2>&1 || \
  gcloud iam service-accounts create "$SA_NAME" --display-name="Sales Agent (Cloud Run)"
for role in roles/datastore.user roles/aiplatform.user roles/secretmanager.secretAccessor roles/logging.logWriter; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:$SA" --role="$role" --condition=None >/dev/null
done

put_secret() { # name, value
  if gcloud secrets describe "$1" >/dev/null 2>&1; then
    printf '%s' "$2" | gcloud secrets versions add "$1" --data-file=- >/dev/null
  else
    printf '%s' "$2" | gcloud secrets create "$1" --data-file=- --replication-policy=automatic >/dev/null
  fi
}

echo "==> Secrets"
if ! gcloud secrets describe sales-agent-session-secret >/dev/null 2>&1; then
  put_secret sales-agent-session-secret "$(openssl rand -hex 32)"
  echo "    created session secret"
fi
if ! gcloud secrets describe sales-agent-oauth-client-id >/dev/null 2>&1 || [[ "${RESET_OAUTH:-}" == "1" ]]; then
  echo "    Paste the OAuth client from APIs & Services > Credentials (type: Web application)."
  read -rp "    OAuth client ID: " CID
  read -rsp "    OAuth client secret (hidden): " CSECRET; echo
  [[ -z "$CID" || -z "$CSECRET" ]] && { echo "Both values are required."; exit 1; }
  put_secret sales-agent-oauth-client-id "$CID"
  put_secret sales-agent-oauth-client-secret "$CSECRET"
fi

echo "==> Building and deploying to Cloud Run (3-5 minutes)"
gcloud run deploy "$SERVICE" --source . --region "$REGION" \
  --service-account "$SA" --allow-unauthenticated \
  --memory 512Mi --cpu 1 --min-instances 0 --max-instances 3 --timeout 120 \
  --set-env-vars "^|^NODE_ENV=production|GOOGLE_CLOUD_PROJECT=$PROJECT_ID|ALLOWED_DOMAIN=$ALLOWED_DOMAIN|ALLOWED_EMAILS=$ALLOWED_EMAILS|CLAUDE_MODEL=$CLAUDE_MODEL|VERTEX_REGION=$VERTEX_REGION" \
  --set-secrets "SESSION_SECRET=sales-agent-session-secret:latest,OAUTH_CLIENT_ID=sales-agent-oauth-client-id:latest,OAUTH_CLIENT_SECRET=sales-agent-oauth-client-secret:latest"

URL="$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')"
gcloud run services update "$SERVICE" --region "$REGION" --update-env-vars "BASE_URL=$URL" >/dev/null

cat <<EOF

Deployed: $URL

One step left, if you haven't done it yet:
  APIs & Services > Credentials > your OAuth client > Authorized redirect URIs, add:
    $URL/auth/callback
Then open $URL and sign in with your @$ALLOWED_DOMAIN account.
EOF
