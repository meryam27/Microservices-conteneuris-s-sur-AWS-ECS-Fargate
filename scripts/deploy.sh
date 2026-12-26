#!/usr/bin/env bash
set -euo pipefail
: "${OWNER:?}" "${REPOSITORY:?}" "${CERT_ARN:?}" "${CONNECTION_ARN:?}" "${CLIENT_CIDR:?}"
export AWS_REGION=${AWS_REGION:-eu-west-3}
export AWS_DEFAULT_REGION=$AWS_REGION
account=$(aws sts get-caller-identity --query Account --output text)
[[ $CERT_ARN == "arn:aws:acm:$AWS_REGION:$account:certificate/"* && $CONNECTION_ARN == *":$AWS_REGION:$account:connection/"* && $CLIENT_CIDR == */32 ]] || { echo "Verify region, account and /32"; exit 1; }
ctx=(-c owner="$OWNER" -c repo="$REPOSITORY" -c cert="$CERT_ARN" -c connection="$CONNECTION_ARN" -c cidr="$CLIENT_CIDR")
if [[ ${1:-} == destroy ]]; then
  npx cdk destroy ManaraPlatform "${ctx[@]}"
  npx cdk destroy ManaraRegistry "${ctx[@]}"
  exit
fi
npx cdk bootstrap "aws://$account/$AWS_REGION" "${ctx[@]}"
npx cdk deploy ManaraRegistry "${ctx[@]}" --outputs-file registry.json
repo=$(jq -r .ManaraRegistry.Repository registry.json)
if ! aws ecr describe-images --repository-name manara-services --image-ids imageTag=seed >/dev/null 2>&1; then
  aws ecr get-login-password | docker login --username AWS --password-stdin "${repo%%/*}"
  docker build --platform linux/amd64 -t "$repo:seed" app
  docker push "$repo:seed"
fi
npx cdk deploy ManaraPlatform "${ctx[@]}" --outputs-file outputs.json
jq .ManaraPlatform outputs.json
