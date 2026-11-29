#!/usr/bin/env bash
# Maintainer's release script:  scripts/release.sh X.Y.Z [--push]
# Checks (on main, clean tree, tests pass, CHANGELOG.md has a section for X.Y.Z), bumps package.json and package-lock.json (not needed when the version is already X.Y.Z),
# commits "Release X.Y.Z" and creates the annotated tag vX.Y.Z. It does NOT push unless --push is given. With --push and a logged-in `gh`, it also creates the
# GitHub Release with the changelog text and, when a signed Alex Link installer for the version in connector/windows/src/alexconn/version.py is in data/connector/,
# attaches AlexLink-Setup-<v>.exe and alexlink-latest.json (version, sha256, size, signature).
# MESIMOT_RELEASE_SKIP_TESTS=1 skips the test run (used by the throw-away test of this script).
set -euo pipefail
cd "$(dirname "$0")/.."
ver="${1:?usage: scripts/release.sh X.Y.Z [--push]}"; push=0; [ "${2:-}" = "--push" ] && push=1
[[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version must look like 1.2.3"; exit 1; }
tag="v$ver"
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || { echo "run this on main"; exit 1; }
[ -z "$(git status --porcelain --untracked-files=no | grep -v ' CHANGELOG.md$' || true)" ] || { echo "the tree has uncommitted changes (only CHANGELOG.md may be uncommitted: it goes into the release commit)"; exit 1; }
git rev-parse -q --verify "refs/tags/$tag" >/dev/null && { echo "tag $tag already exists"; exit 1; }
grep -qE "^## +v?${ver//./\\.}( |$)" CHANGELOG.md || { echo "CHANGELOG.md has no section for $ver"; exit 1; }
cur="$(node -p "require('./package.json').version")"
newest="$(git tag --list 'v[0-9]*.[0-9]*.[0-9]*' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sed 's/^v//' | sort -V | tail -1 || true)"
if [ -n "$newest" ] && [ "$(printf '%s\n%s\n' "$newest" "$ver" | sort -V | tail -1)" != "$ver" ]; then echo "$ver is not newer than the last release $newest"; exit 1; fi
if [ "${MESIMOT_RELEASE_SKIP_TESTS:-0}" != 1 ]; then
  MESIMOT_DB_KEY_FILE="${TMPDIR:-/tmp}/mesimot-test-db.key" MESIMOT_CONFIG=test/fixtures/config.json node --test test/*.test.js || { echo "tests failed: no release"; exit 1; }
fi
if [ "$cur" != "$ver" ]; then
  node -e "
const fs=require('fs');const v=process.argv[1];
for (const f of ['package.json','package-lock.json']) { if(!fs.existsSync(f)) continue; const j=JSON.parse(fs.readFileSync(f,'utf8')); j.version=v; if (j.packages&&j.packages['']) j.packages[''].version=v; fs.writeFileSync(f, JSON.stringify(j,null,2)+'\n'); }" "$ver"
fi
git add package.json package-lock.json CHANGELOG.md 2>/dev/null || git add package.json CHANGELOG.md
if ! git diff --cached --quiet; then git commit -q -m "Release $ver"; else echo "nothing to commit: the version and the changelog are already committed"; fi
section="$(awk -v v="$ver" 'BEGIN{p=0} /^## /{ if(p) exit; if ($0 ~ "^## +v?" v "( |$)") p=1 } p' CHANGELOG.md)"
git tag -a "$tag" -m "Release $ver" -m "$section"
echo "Created $tag at $(git rev-parse --short HEAD)."
if [ "$push" = 0 ]; then echo "Publish with:  git push origin main $tag"; exit 0; fi
git push origin main && git push origin "$tag"   # main first: the pre-push guard accepts a tag only when its commit is already on the published main
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  assets=(); tmp="$(mktemp -d)"
  av="$(sed -n 's/^\xEF\xBB\xBF\?VERSION = "\(.*\)"/\1/p' connector/windows/src/alexconn/version.py | head -1)"
  if [ -n "$av" ] && [ -f "data/connector/AlexLink-Setup-$av.exe" ] && [ -f data/connector/latest.json ]; then
    node -e "const j=require('./data/connector/latest.json'); if(j.version!==process.argv[1]||!j.signature) process.exit(3); require('fs').writeFileSync(process.argv[2], JSON.stringify({version:j.version,sha256:j.sha256,size:j.size,signature:j.signature},null,1)+'\n')" "$av" "$tmp/alexlink-latest.json" \
      && assets=("data/connector/AlexLink-Setup-$av.exe" "$tmp/alexlink-latest.json") || echo "Alex Link $av is not signed in data/connector/: no installer attached"
  fi
  printf '%s\n' "$section" | sed '1d' > "$tmp/notes.md"
  gh release create "$tag" --title "Alex Tasks $ver" --notes-file "$tmp/notes.md" "${assets[@]}"
  rm -rf "$tmp"
else echo "gh is not logged in: the GitHub Release was not created (the tag is pushed; create the release by hand)"; fi
