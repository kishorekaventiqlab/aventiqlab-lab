#!/usr/bin/env bash
# Build the base and sample challenge images for ARM64 and push the challenge
# image to the ECR repo created by the CDK stack.
# Usage: scripts/push-image.sh   (needs Docker running and AWS credentials)
set -euo pipefail

cd "$(dirname "$0")/.."
STACK=AventiqWorkspacePoc
REGION="${AWS_REGION:-$(aws configure get region || echo ap-south-1)}"

out() {
  aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
REPO_URI="$(out RepositoryUri)"
TAG="$(out ChallengeTag)"
REGISTRY="${REPO_URI%%/*}"

echo "Building images (linux/arm64)…"
docker build --platform linux/arm64 -t aventiq-workspace-base:latest images/base
docker build --platform linux/arm64 -t aventiq-challenge-sample:latest images/challenge-sample

echo "Pushing to ${REPO_URI}:${TAG}…"
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$REGISTRY"
docker tag aventiq-challenge-sample:latest "$REPO_URI:$TAG"
docker push "$REPO_URI:$TAG"
echo "Done: $REPO_URI:$TAG"
