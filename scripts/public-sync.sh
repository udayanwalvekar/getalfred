#!/bin/zsh
# The public copy of the code (product.json "source", e.g. github.com/udayanwalvekar/getalfred): one commit per
# release, made from this private repo's main.
#
#   scripts/public-sync.sh CLONE_DIR [--push]
#     CLONE_DIR: a clone of the public repo (made here if it does not exist; a public clone needs no access).
#     Exports origin/main with `git archive` (export-ignore respected: HANDOFF.md stays private), replaces the clone's
#     tree with it, runs the privacy scan on exactly what would go out (refuses on any hit), and commits it as
#     "Alfred <version>" with the public author (the repo owner's GitHub noreply address). Nothing is pushed unless --push is given; then it pushes with GH_TOKEN
#     (a token with write access to the public repo, from the environment; never printed, never on a command line).
#
# ALFRED_PRIVATE_WORDS must name the private word list (kept outside the repo), as for scripts/release.sh. Fetching
# this private repo's main needs access to it (GH_TOKEN, through gh's git credential helper).
emulate -L zsh; setopt err_exit pipe_fail
ROOT=${0:A:h:h}
CLONE=${1:?usage: public-sync.sh CLONE_DIR [--push]}
CLONE=${CLONE:a}   # absolute, before anything changes folder (a relative one would land inside this repo)
PUSH=$2
NODE=$(command -v node); [[ -x /opt/homebrew/opt/node@24/bin/node ]] && NODE=/opt/homebrew/opt/node@24/bin/node
[[ -r ${ALFRED_PRIVATE_WORDS:-} ]] || { print -u2 "set ALFRED_PRIVATE_WORDS to the private word list (kept outside the repo): nothing synced"; exit 1 }
export ALFRED_PRIVATE_WORDS
cd $ROOT
SOURCE=$(plutil -extract source raw -o - product.json 2>/dev/null) || { print -u2 "product.json has no \"source\" (the public repo's link)"; exit 1 }
[[ $SOURCE == https://github.com/*/* ]] || { print -u2 "product.json \"source\" is not a GitHub repo link: $SOURCE"; exit 1 }
# the public author: the repo's owner, with GitHub's private noreply address (made from the owner's id, so no name or
# address is written in this file)
AUTHOR_NAME=${${SOURCE#https://github.com/}%%/*}
AUTHOR_ID=$(gh api users/$AUTHOR_NAME --jq .id 2>/dev/null) || { print -u2 "could not look up $AUTHOR_NAME on GitHub (gh, with GH_TOKEN)"; exit 1 }
[[ $AUTHOR_ID == <-> ]] || { print -u2 "GitHub gave no id for $AUTHOR_NAME"; exit 1 }
AUTHOR_EMAIL=$AUTHOR_ID+$AUTHOR_NAME@users.noreply.github.com
git fetch -q origin main
V=$(git show origin/main:package.json | $NODE -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).version)')
SHA=$(git rev-parse --short origin/main)

# 1. what would go out: origin/main as git archive makes it
STAGE=$(mktemp -d)
trap 'rm -rf -- "$STAGE"' EXIT
git archive --format=tar origin/main | tar -x -C $STAGE
for f in HANDOFF.md docs/link.png; do   # builders' notes, and a picture of a real WhatsApp link code: never public
  [[ -e $STAGE/$f ]] && { print -u2 "$f is in the export (its export-ignore is gone): nothing synced"; exit 1 }
done
# the scan reads text files: anything it would skip must not be there to begin with
if [[ -n $(find $STAGE -type l -print -quit) ]]; then print -u2 "a symlink is in the export: nothing synced"; exit 1; fi
if [[ -n $(find $STAGE -type f -size +20M -print -quit) ]]; then print -u2 "a file over 20 MB is in the export: nothing synced"; exit 1; fi
# the private repo's name stays private (as in the npm package): the public product.json has no "repo"
$NODE -e 'const f=process.argv[1],fs=require("fs");const j=JSON.parse(fs.readFileSync(f,"utf8"));delete j.repo;fs.writeFileSync(f,JSON.stringify(j,null,2)+"\n")' $STAGE/product.json

# 2. the privacy scan, on exactly that
if ! $NODE $ROOT/scripts/privacy-scan.ts $STAGE; then print -u2 "the privacy scan found something: nothing synced"; exit 1; fi

# 3. the clone: made if missing, then its tree becomes the export (its .git stays)
if [[ ! -d $CLONE/.git ]]; then
  [[ -e $CLONE ]] && { print -u2 "$CLONE exists and is not a git clone"; exit 1 }
  git clone -q $SOURCE.git $CLONE
fi
cd $CLONE
[[ $(git remote get-url origin) == $SOURCE(|.git) ]] || { print -u2 "$CLONE is not a clone of $SOURCE"; exit 1 }
[[ -z $(git status --porcelain) ]] || { print -u2 "$CLONE has changes of its own: nothing synced"; exit 1 }
git fetch -q origin
if git rev-parse -q --verify origin/main >/dev/null; then git checkout -q -B main origin/main
else print "The public repo has no main yet: the first commit makes it."; git checkout -q --orphan main 2>/dev/null || true; fi
git ls-files -z | xargs -0 rm -f --
find . -mindepth 1 -type d -not -path './.git*' -empty -delete 2>/dev/null || true
(cd $STAGE && tar -cf - .) | tar -xf -
git add -A
if [[ -z $(git status --porcelain) ]]; then print "The public copy already matches $V ($SHA): nothing to commit."
else
  GIT_AUTHOR_NAME=$AUTHOR_NAME GIT_AUTHOR_EMAIL=$AUTHOR_EMAIL GIT_COMMITTER_NAME=$AUTHOR_NAME GIT_COMMITTER_EMAIL=$AUTHOR_EMAIL \
    git commit -q -m "Alfred $V"
  print "Committed \"Alfred $V\" in $CLONE (from private main $SHA): $(git show --stat --format= HEAD | tail -1)"
fi

# 4. push only when asked, with the token from the environment (a credential helper reads it; nothing printed)
if [[ $PUSH == --push ]]; then
  [[ -n ${GH_TOKEN:-} ]] || { print -u2 "--push needs GH_TOKEN (write access to $SOURCE)"; exit 1 }
  git -c credential.helper= -c 'credential.helper=!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f' push -q origin main
  print "Pushed to $SOURCE."
else
  print "Not pushed. To push: scripts/public-sync.sh $CLONE --push (with GH_TOKEN)."
fi
