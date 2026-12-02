#!/usr/bin/env bash
# Publishes the static site to S3 and refreshes the CloudFront cache.
# Usage: ./deploy/deploy.sh        (requires AWS CLI v2, signed in with `aws login`)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SITE="$HERE/../site"
# shellcheck disable=SC1091
source "$HERE/settings.env"

upload() { # file, content-type
  aws s3 cp "$SITE/$1" "s3://$BUCKET/$1" --content-type "$2" \
    --cache-control "public, max-age=300" --region "$REGION" --only-show-errors
}

echo "Uploading site to s3://$BUCKET ..."
upload index.html "text/html; charset=utf-8"
upload styles.css "text/css; charset=utf-8"
upload app.js     "application/javascript; charset=utf-8"

echo "Invalidating CloudFront cache ..."
INV=$(aws cloudfront create-invalidation --distribution-id "$DISTRIBUTION" --paths "/*" \
  --query "Invalidation.Id" --output text)
aws cloudfront wait invalidation-completed --distribution-id "$DISTRIBUTION" --id "$INV"

echo "Live: https://$DOMAIN"
