#!/usr/bin/env bash
# Smoke-test API + optional SQS queue stats every INTERVAL seconds (default 900 = 15 minutes).
# Requires: curl. Optional: aws CLI + credentials for queue/DynamoDB checks.
# Set API_ID (required), QUEUE_URL, PAYMENTS_TABLE_NAME from stack outputs—avoid committing account-specific values.

set -u

API_ID="${API_ID:-}"
REGION="${AWS_REGION:-us-west-1}"
QUEUE_URL="${QUEUE_URL:-}"
PAYMENTS_TABLE_NAME="${PAYMENTS_TABLE_NAME:-}"
INTERVAL="${INTERVAL:-900}"
RUN_ONCE="${RUN_ONCE:-0}"
BASE_URL="https://${API_ID}.execute-api.${REGION}.amazonaws.com"

PAYMENT_ID=""

log() {
  printf '[%s] %s\n' "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$*"
}

parse_payment_id() {
  local json="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 -c "import json,sys; d=json.loads(sys.argv[1]); print(d.get('paymentId') or '')" "$json" 2>/dev/null || true
    return 0
  fi
  echo "$json" | sed -n 's/.*"paymentId"[[:space:]]*:[[:space:]]*"\(pay_[^"]*\)".*/\1/p'
}

check_health() {
  local code body
  body=$(curl -sS -w "\n%{http_code}" "${BASE_URL}/health") || return 1
  code=$(echo "$body" | tail -n1)
  body=$(echo "$body" | sed '$d')
  if [[ "$code" != "200" ]]; then
    log "GET /health FAILED http=$code body=$body"
    return 1
  fi
  log "GET /health ok ($code) $body"
}

confirm_payment() {
  local order_id code body payload
  PAYMENT_ID=""
  order_id="smoke-$(date -u +"%Y%m%dT%H%M%SZ")-$RANDOM"
  payload=$(printf '{"orderId":"%s","amount":1,"currency":"USD"}' "$order_id")
  body=$(curl -sS -w "\n%{http_code}" -X POST "${BASE_URL}/payments/confirm" \
    -H "content-type: application/json" \
    -d "$payload") || return 1
  code=$(echo "$body" | tail -n1)
  body=$(echo "$body" | sed '$d')
  if [[ "$code" != "202" ]]; then
    log "POST /payments/confirm FAILED http=$code body=$body"
    return 1
  fi
  PAYMENT_ID="$(parse_payment_id "$body")"
  log "POST /payments/confirm ok ($code) $body"
}

queue_depth() {
  if [[ -z "$QUEUE_URL" ]]; then
    log "QUEUE_URL not set; skipping queue stats"
    return 0
  fi
  if ! command -v aws >/dev/null 2>&1; then
    log "aws CLI not found; skipping queue stats"
    return 0
  fi
  local attrs
  attrs=$(aws sqs get-queue-attributes \
    --region "$REGION" \
    --queue-url "$QUEUE_URL" \
    --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible \
    --output text \
    --query 'Attributes' 2>&1) || {
    log "SQS get-queue-attributes FAILED: $attrs"
    return 0
  }
  log "SQS attributes: $attrs"
}

check_dynamo_item() {
  if [[ -z "$PAYMENTS_TABLE_NAME" ]]; then
    log "PAYMENTS_TABLE_NAME not set; skipping DynamoDB verification"
    return 0
  fi
  if ! command -v aws >/dev/null 2>&1 || [[ -z "$PAYMENT_ID" ]]; then
    return 0
  fi
  local i out
  for i in {1..15}; do
    sleep 1
    out=$(aws dynamodb get-item \
      --region "$REGION" \
      --table-name "$PAYMENTS_TABLE_NAME" \
      --key "{\"paymentId\":{\"S\":\"${PAYMENT_ID}\"}}" \
      --output text \
      --query 'Item.paymentId.S' 2>&1) || true
    if [[ -n "$out" && "$out" == "$PAYMENT_ID" ]]; then
      log "DynamoDB get-item ok paymentId=$PAYMENT_ID (after ${i}s)"
      return 0
    fi
  done
  log "DynamoDB get-item FAILED: no item for paymentId=$PAYMENT_ID after 15s ($out)"
  return 1
}

run_once() {
  log "--- cycle start ---"
  local ok=0
  check_health || ok=1
  confirm_payment || ok=1
  check_dynamo_item || ok=1
  queue_depth || true
  if [[ "$ok" -eq 0 ]]; then
    log "--- cycle ok ---"
  else
    log "--- cycle had failures ---"
  fi
  return "$ok"
}

if [[ -z "$API_ID" ]]; then
  log "Set API_ID to the id in stack output ApiUrl (hostname before .execute-api), e.g. export API_ID=abc123xyz"
  exit 1
fi

log "Base URL: $BASE_URL"
log "Queue URL: ${QUEUE_URL:-not set}"
log "Payments table: ${PAYMENTS_TABLE_NAME:-not set}"

if [[ "$RUN_ONCE" == "1" ]]; then
  run_once
  exit $?
fi

log "Interval: ${INTERVAL}s (default 900 = 15m; set INTERVAL to change; RUN_ONCE=1 for single cycle)"

while true; do
  run_once || true
  sleep "$INTERVAL"
done
