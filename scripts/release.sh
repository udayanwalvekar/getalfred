#!/bin/zsh
# The release's local checks and files (from 0.4.2 the publish itself happens in the public repo: see HANDOFF.md,
# "Releasing": this, then scripts/public-sync.sh CLONE --push, then the tag v<version> there, and its release workflow
# publishes to npm by trusted publishing). --publish below is the older, by-hand way (his npm login and 2FA).
#
# Make a release's files from a clean checkout of a tag on main:
#   <npm package>-<v>.tgz (+ .files.txt)  the npm package people install with `npx <package>` and update from
#   <name>-<v>.tar.gz, its .sha256, install.sh   the private repo's GitHub release: installs of 0.3.1 and older ask
#                                          GitHub (gh) for updates, so they find the new version there and move to npm
#
#   scripts/release.sh OUTDIR              the files for the version in package.json, from this checkout
#   scripts/release.sh OUTDIR --publish    also publishes both: first `npm publish` (needs `npm login` as the package's
#                                          owner), then the private repo's GitHub release (needs GH_TOKEN with access)
#
# The tag must be on main and the tree clean: everything a person's Mac runs went through a reviewed pull request.
# The release's own tests run twice before anything is made public, the way each updater runs them: in the npm
# package's own layout (0.4.0 and later update from npm) and in the GitHub tarball's (0.3.1 and older).
emulate -L zsh; setopt err_exit pipe_fail
ROOT=${0:A:h:h}
cd $ROOT
OUT=${1:?usage: release.sh OUTDIR [--publish]}
NAME=$(plutil -extract name raw -o - product.json); TITLE=$(plutil -extract title raw -o - product.json); REPO=$(plutil -extract repo raw -o - product.json)
NPM=$(plutil -extract npm raw -o - product.json)
V=$(plutil -extract version raw -o - package.json)
[[ -z $(git status --porcelain) ]] || { print -u2 "the checkout has changes; release from a clean tag"; exit 1 }
if [[ $2 == --publish ]]; then
  # the privacy scan's word list (his names, company, accounts) lives outside the repo; the release's tests read it
  [[ -r ${ALFRED_PRIVATE_WORDS:-} ]] || { print -u2 "set ALFRED_PRIVATE_WORDS to the private word list (kept outside the repo): nothing published"; exit 1 }
  export ALFRED_PRIVATE_WORDS
  git fetch -q origin main
  git merge-base --is-ancestor HEAD origin/main || { print -u2 "HEAD is not on origin/main: only reviewed, merged code is released"; exit 1 }
fi
grep -q "^## $V" WHATSNEW.md || { print -u2 "WHATSNEW.md has no '## $V' section"; exit 1 }
mkdir -p $OUT
NODE=$(command -v node); [[ -x /opt/homebrew/opt/node@24/bin/node ]] && NODE=/opt/homebrew/opt/node@24/bin/node
STAGE=$(mktemp -d)
git archive --format=tar --prefix=$NAME-$V/ HEAD | tar -x -C $STAGE
chmod +x $STAGE/$NAME-$V/bin/cli
# the old-chats helper, prebuilt (both chips, signed ad hoc): nothing compiles on her Mac (fresh-Mac run, 12 Dec 2026)
zsh $STAGE/$NAME-$V/scripts/history-helper.sh prebuild $STAGE/$NAME-$V/prebuilt || { print -u2 "the old-chats helper could not be built"; exit 1 }
# the npm package, from the same files (no git history, an allowlist of what goes in)
PATH=${NODE:h}:$PATH $NODE scripts/pack.ts $OUT --from $STAGE/$NAME-$V || { print -u2 "the npm package could not be made"; exit 1 }
TGZ=$OUT/${${NPM#@}//\//-}-$V.tgz
tar -tzf $TGZ | grep -qx 'package/prebuilt/wa-history-copy' || { print -u2 "the package has no prebuilt old-chats helper"; exit 1 }

# the release's own tests, run the way each updater runs them on a person's Mac (a folder with no .git, packages from
# npm ci --omit=dev): a release that fails them never goes out (0.1.1 did, and every Mac refused it)
# The two layouts also run in two time zones: the npm package's in this Mac's own, the GitHub tarball's in UTC (like
# the public repo's CI). Tests written on a Mac in India once passed here and failed on every Mac elsewhere, and every
# one of those Macs refuses an update whose tests fail (12 Dec 2026).
selftest() {  # selftest DIR LOG [TZ]
  (cd $1 && PATH=${NODE:h}:$PATH npm ci --omit=dev --no-audit --no-fund --loglevel=error >/dev/null \
    && env ${3:+TZ=$3} CLAUDE_WA_NO_CONFIG=1 ALFRED_PRIVATE_WORDS=${ALFRED_PRIVATE_WORDS:-} PATH=${NODE:h}:/usr/bin:/bin:/usr/sbin:/sbin $NODE --test --test-concurrency=1 'test/**/*.test.ts' > $2 2>&1)
}
if [[ -z $SKIP_TESTS ]]; then
  CHECK=$(mktemp -d); tar -xzf $TGZ -C $CHECK
  cp $CHECK/package/runtime/package.json $CHECK/package/package.json; cp $CHECK/package/runtime/package-lock.json $CHECK/package/package-lock.json
  selftest $CHECK/package $OUT/selftest-npm.log || { print -u2 "the release's own tests failed in the npm package (see $OUT/selftest-npm.log): nothing published"; exit 1 }
  rm -rf $CHECK
  print "the release's own tests pass in the npm package, in this Mac's time zone, $(date +%Z) ($(grep -E '^ℹ pass' $OUT/selftest-npm.log))"
  CHECK=$(mktemp -d); cp -R $STAGE/$NAME-$V/. $CHECK/
  selftest $CHECK $OUT/selftest.log UTC || { print -u2 "the release's own tests failed in the GitHub tarball, in UTC (see $OUT/selftest.log): nothing published"; exit 1 }
  rm -rf $CHECK
  print "the release's own tests pass in the GitHub tarball, in UTC ($(grep -E '^ℹ pass' $OUT/selftest.log))"
fi
COPYFILE_DISABLE=1 tar -czf $OUT/$NAME-$V.tar.gz -C $STAGE $NAME-$V
(cd $OUT && shasum -a 256 $NAME-$V.tar.gz > $NAME-$V.tar.gz.sha256)
sed -e "s|@@NAME@@|$NAME|g" -e "s|@@REPO@@|$REPO|g" -e "s|@@TITLE@@|$TITLE|g" installer/install.sh.in > $OUT/install.sh
rm -rf $STAGE
print "made $TGZ, $OUT/$NAME-$V.tar.gz ($(du -h $OUT/$NAME-$V.tar.gz | cut -f1)), its sha256 and install.sh"
if [[ $2 != --publish ]]; then
  print "to publish both (npm first, signed in as the package's owner): scripts/release.sh $OUT --publish"
  exit 0
fi
# 1. npm, from the first user's own npm account (a sandbox points npm_config_registry at a local registry instead).
#    Before the very first publish, the name must still be free: npm view <package> answers 404.
PATH=${NODE:h}:$PATH npm publish $TGZ --access public || { print -u2 "npm publish failed: nothing else published"; exit 1 }
# 2. the private repo's GitHub release, for installs that still update through GitHub
notes=$(awk -v v="## $V" '$0 ~ "^## " {p = ($0 ~ "^"v)} p' WHATSNEW.md | tail -n +2)
gh release create v$V -R $REPO --target $(git rev-parse HEAD) --title "$TITLE $V" --notes "$notes" \
  $OUT/$NAME-$V.tar.gz $OUT/$NAME-$V.tar.gz.sha256 $OUT/install.sh
