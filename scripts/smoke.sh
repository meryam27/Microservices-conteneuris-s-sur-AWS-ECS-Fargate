#!/usr/bin/env bash
set -euo pipefail
: "${BASE:?https://api.example.org}"
[[ $BASE == https://* ]]
secret=$(jq -r .ManaraPlatform.LoginSecret outputs.json)
token=$(aws secretsmanager get-secret-value --secret-id "$secret" --query SecretString --output text |
 jq -Rc '{user:"demo",password:.}' | curl -fsS -H 'Content-Type: application/json' -d @- "$BASE/api/auth/login" | jq -er .token)
request(){ curl -fsS -H @- -H 'Content-Type: application/json' "$@" <<<"Authorization: Bearer $token"; }
order=$(request -d '{"sku":"INPT","qty":2}' "$BASE/api/orders")
echo "$order" | jq -e 'select(.notification=="confirmed")'
id=$(jq -er .id <<<"$order")
request "$BASE/api/orders/$id" | jq -e '.qty==2'
request "$BASE/api/notifications/$id" | jq -e '.message=="Order confirmed"'
test "$(curl -sS -o /dev/null -w '%{http_code}' "$BASE/internal/session")" = 404
echo 'Smoke OK'
