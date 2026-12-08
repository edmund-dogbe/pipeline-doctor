#!/bin/bash
# Back up the n8n database to S3. Run it daily from cron (see docs/setup.md, "Backups").
#
# Reads two values from docker/.env (the file next to this script):
#   BACKUP_BUCKET  the backup_bucket output of Terraform (required)
#   AWS_REGION     the bucket's region (optional, default us-east-1)
# Uses full paths because cron runs with a minimal PATH. Override with DOCKER=... or AWS=...
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOCKER="${DOCKER:-/usr/bin/docker}"
AWS="${AWS:-/snap/bin/aws}"
env_value() { grep -E "^$1=" "$DIR/.env" 2>/dev/null | tail -n 1 | cut -d= -f2- || true; }

BUCKET="${BACKUP_BUCKET:-$(env_value BACKUP_BUCKET)}"
REGION="${AWS_REGION:-$(env_value AWS_REGION)}"
export AWS_DEFAULT_REGION="${REGION:-us-east-1}"
if [ -z "$BUCKET" ]; then
  echo "BACKUP_BUCKET is not set: add it to $DIR/.env (the backup_bucket Terraform output)" >&2
  exit 1
fi

KEY="n8n-$(date -u +%F).sql.gz"
TMP=$(mktemp /tmp/n8n-backup.XXXXXX.sql.gz)
trap 'rm -f "$TMP"' EXIT

echo "$(date -u +%FT%TZ) backup start -> s3://$BUCKET/$KEY"
cd "$DIR"
# Dump to a local file first, so a failed dump never uploads a half-written backup
"$DOCKER" compose exec -T postgres pg_dump -U n8n -d n8n </dev/null | gzip -9 > "$TMP"
gzip -t "$TMP"
SIZE=$(stat -c %s "$TMP")
if [ "$SIZE" -lt 1024 ]; then
  echo "backup too small ($SIZE bytes), not uploading" >&2
  exit 1
fi
"$AWS" s3 cp --only-show-errors "$TMP" "s3://$BUCKET/$KEY"
echo "$(date -u +%FT%TZ) backup done: $KEY ($SIZE bytes)"
