#!/usr/bin/env bash
set -euo pipefail
gh auth status
if [ ! -e .git ]; then git init -b main; fi
git add .gitignore README.md app infra scripts docs package*.json cdk.json compose.yaml appspec.yaml buildspec.yml
git diff --cached --stat
read -rp "Publish these files publicly to GitHub? Type PUBLIC: " answer
[[ $answer == PUBLIC ]]
git commit -m "Manara SAA project 6: ECS Fargate microservices"
gh repo create manara-ecs --public --source=. --remote=origin --push
gh repo view --json url --jq .url
