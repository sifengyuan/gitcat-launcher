#!/usr/bin/env bash
# bump package.json version, commit, tag vX.Y.Z, push (triggers publish CI)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PART="patch"
PUSH=1
for arg in "$@"; do
  case "$arg" in
    patch|minor|major) PART="$arg" ;;
    --no-push) PUSH=0 ;;
    *)
      echo "Unknown arg: $arg (use patch|minor|major [--no-push])"
      exit 1
      ;;
  esac
done

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Not a git repository"
  exit 1
fi

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Working tree is dirty. Commit or stash first."
  git status --short
  exit 1
fi

OLD="$(node -p "require('./package.json').version")"
NEW="$(PART="$PART" node <<'EOF'
const fs = require("fs");
const path = "package.json";
const pkg = JSON.parse(fs.readFileSync(path, "utf8"));
const parts = String(pkg.version).split(".").map((n) => parseInt(n, 10));
if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) {
  throw new Error("version must be semver X.Y.Z, got " + pkg.version);
}
const part = process.env.PART || "patch";
if (part === "major") {
  parts[0] += 1;
  parts[1] = 0;
  parts[2] = 0;
} else if (part === "minor") {
  parts[1] += 1;
  parts[2] = 0;
} else if (part === "patch") {
  parts[2] += 1;
} else {
  throw new Error("unknown part: " + part);
}
pkg.version = parts.join(".");
fs.writeFileSync(path, JSON.stringify(pkg, null, 2) + "\n");
process.stdout.write(pkg.version);
EOF
)"

TAG="v${NEW}"
if git rev-parse "$TAG" >/dev/null 2>&1; then
  echo "Tag already exists: $TAG"
  exit 1
fi

git add package.json
git commit -m "chore: release ${NEW}"
git tag "$TAG"

echo "Bumped ${OLD} → ${NEW}, tagged ${TAG}"

if [[ "$PUSH" -eq 1 ]]; then
  BRANCH="$(git rev-parse --abbrev-ref HEAD)"
  git push origin "$BRANCH"
  git push origin "$TAG"
  echo "Pushed ${BRANCH} and ${TAG}"
else
  echo "Skipped push. Run: git push origin HEAD && git push origin ${TAG}"
fi
