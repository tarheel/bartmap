#!/usr/bin/env bash
# Run once, in Cloud Shell, after bootstrap.sh and the proxy's first deploy. Sets up the recording
# behind the time-lapse replay: a private bucket for the day files, leave for the proxy to read and
# write there (and nowhere else), and a timer that has the proxy poll once a minute day and night.
#
#   bash history.sh <project-id>
#
# Safe to run again. To stop recording: gcloud scheduler jobs pause bartmap-record --location us-central1
set -euo pipefail

PROJECT="${1:?project id}"
REGION=us-central1
BUCKET="gs://$PROJECT-bartmap-history" # the deploy workflow gives the proxy this name
JOB=bartmap-record

gcloud config set project "$PROJECT" >/dev/null
gcloud services enable storage.googleapis.com cloudscheduler.googleapis.com
NUMBER=$(gcloud projects describe "$PROJECT" --format 'value(projectNumber)')

# No soft delete: each day's file is replaced every few minutes, and every old copy would be billed for a week.
gcloud storage buckets describe "$BUCKET" >/dev/null 2>&1 ||
  gcloud storage buckets create "$BUCKET" --location "$REGION" --uniform-bucket-level-access \
    --public-access-prevention --soft-delete-duration 0
gcloud storage buckets add-iam-policy-binding "$BUCKET" --role roles/storage.objectUser \
  --member "serviceAccount:bartmap-run@$PROJECT.iam.gserviceaccount.com" >/dev/null

gcloud scheduler jobs describe "$JOB" --location "$REGION" >/dev/null 2>&1 ||
  gcloud scheduler jobs create http "$JOB" --location "$REGION" --schedule "* * * * *" --http-method GET \
    --uri "https://bartmap-proxy-$NUMBER.$REGION.run.app/api/record" --attempt-deadline 60s

echo "Done. Recording starts within a minute, once the version of the proxy that records is deployed."
