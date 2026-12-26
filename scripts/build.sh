#!/usr/bin/env bash
set -euo pipefail
npm ci --prefix app --ignore-scripts
docker run -d --name sessions -p 127.0.0.1:16479:6379 redis:7-alpine
trap 'docker rm -f sessions >/dev/null' EXIT
REDIS_PORT=16479 node scripts/test.mjs
aws ecr get-login-password | docker login --username AWS --password-stdin "${REPO%%/*}"
image="$REPO:build-$CODEBUILD_BUILD_NUMBER-${CODEBUILD_BUILD_ID##*:}"
docker build -t "$image" app
docker push "$image"
for name in auth orders notifications; do
  var=${name^^}
  aws ecs describe-task-definition --task-definition "${!var}" --query taskDefinition |
    jq --arg image "$image" '{family,executionRoleArn,taskRoleArn,networkMode,containerDefinitions,volumes,requiresCompatibilities,cpu,memory} | (.containerDefinitions[] | select(.name=="app") | .image)=$image' > "$name.json"
  jq -e --arg image "$image" '.containerDefinitions[] | select(.name=="app" and .image==$image)' "$name.json" >/dev/null
done
