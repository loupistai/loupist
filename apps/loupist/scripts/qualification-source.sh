#!/usr/bin/env bash
# Print the product commit qualified by this dispatch. The operations tag has no assets.
set -euo pipefail
test "$GITHUB_REPOSITORY" = loupistai/loupist
test "$GITHUB_REF_TYPE" = tag
test "$GITHUB_REF" = "refs/tags/$GITHUB_REF_NAME"
test "$(git rev-parse HEAD)" = "$(git rev-parse "$GITHUB_SHA^{commit}")"

if [[ "$GITHUB_REF_NAME" == v0.2.0-qualification.1 ]]; then
  test "$CANDIDATE_TAG" = v0.2.0
  test "$PREDECESSOR_TAG" = v0.1.13
  test "$RELEASE_RUN_ID" = 47577152752
  test "$RELEASE_ID" = 470734010
  test "$UPDATE_METHOD" = staged-signed-migration
  test "$PRODUCT_METHOD" = clean-virtual-machine
  test "$CANDIDATE_SEAL" = 5864fa275e9d2ef1a38a04bbdfad98787da4abf10abcf07276bdb15bbf3ced03
  # Both the original annotated tag and its signed-build source are immutable pins.
  original=$(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$CANDIDATE_TAG" --jq '.object.type + " " + .object.sha')
  test "$original" = 'tag 10707f905b4b43196c9414639632029a1819ccb4'
  source=$(gh api "repos/$GITHUB_REPOSITORY/git/tags/10707f905b4b43196c9414639632029a1819ccb4" --jq '.object.sha')
  test "$source" = 8494aabd7d5b4364ab2d4521a934de12823a7478
  echo "$source"
elif [[ "$GITHUB_REF_NAME" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-qualification\.[1-9][0-9]*$ ]]; then
  test "${GITHUB_REF_NAME%-qualification.*}" = "$CANDIDATE_TAG"
  # The remote operations tag (annotated or lightweight) must still select this checkout.
  operations_commit=$(git ls-remote --exit-code origin "$GITHUB_REF" "$GITHUB_REF^{}" |
    awk -v ref="$GITHUB_REF" '
      $2 == ref { tag=$1; tags++ }
      $2 == ref "^{}" { peeled=$1; peels++ }
      END { if (tags != 1 || peels > 1) exit 1; print (peels ? peeled : tag) }
    ')
  test "$operations_commit" = "$(git rev-parse HEAD)"
  api="repos/$GITHUB_REPOSITORY/git"
  object=$(gh api "$api/ref/tags/$CANDIDATE_TAG" --jq 'select(.object.type == "tag") | .object.sha')
  [[ "$object" =~ ^[0-9a-f]{40}$ ]] || exit 1
  source=$(gh api "$api/tags/$object" --jq 'select(.object.type == "commit") | .object.sha')
  [[ "$source" =~ ^[0-9a-f]{40}$ ]] || exit 1
  echo "$source"
else
  test "$GITHUB_REF_NAME" = "$CANDIDATE_TAG"
  git rev-parse HEAD
fi
