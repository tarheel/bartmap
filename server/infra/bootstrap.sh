#!/usr/bin/env bash
# Run once, in Cloud Shell, in the Google Cloud project marblemoose already uses (its shared.sh
# has made the image repository and the GitHub trust). The proxy needs no database and no
# secrets: just a service account to run as, and one GitHub Actions deploys as (only from the
# given repository).
#
#   bash bootstrap.sh <project-id> <github-owner/repo>
set -euo pipefail

PROJECT="${1:?project id}"
GH_REPO="${2:?github owner/repo}"
APP=bartmap

gcloud config set project "$PROJECT" >/dev/null
NUMBER=$(gcloud projects describe "$PROJECT" --format 'value(projectNumber)')
RUN_SA="$APP-run@$PROJECT.iam.gserviceaccount.com"
DEPLOY_SA="$APP-deploy@$PROJECT.iam.gserviceaccount.com"

gcloud iam service-accounts describe "$RUN_SA" >/dev/null 2>&1 ||
  gcloud iam service-accounts create "$APP-run" --display-name "$APP (runs the proxy)"
gcloud iam service-accounts describe "$DEPLOY_SA" >/dev/null 2>&1 ||
  gcloud iam service-accounts create "$APP-deploy" --display-name "$APP (GitHub deploys)"

for role in roles/run.admin roles/artifactregistry.writer; do
  gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$DEPLOY_SA" --role "$role" --condition None >/dev/null
done
gcloud iam service-accounts add-iam-policy-binding "$RUN_SA" --member "serviceAccount:$DEPLOY_SA" --role roles/iam.serviceAccountUser >/dev/null
gcloud iam service-accounts add-iam-policy-binding "$DEPLOY_SA" --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/$NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/$GH_REPO" >/dev/null

echo
echo "Done. The proxy will be at https://$APP-proxy-$NUMBER.us-central1.run.app once the server workflow runs on main."
