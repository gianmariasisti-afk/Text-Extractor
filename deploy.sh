#!/usr/bin/env bash
# deploy.sh — one-command deploy for Text Extractor
#
# Usage:
#   ./deploy.sh "commit message"
#   ./deploy.sh            (will prompt for a message)

set -e

cd "$(dirname "$0")"

LIVE_URL="https://gianmariasisti-afk.github.io/Text-Extractor/"
REPO_URL="https://github.com/gianmariasisti-afk/Text-Extractor"

# Colors (only if stdout is a terminal)
if [ -t 1 ]; then
  BOLD=$'\033[1m'
  DIM=$'\033[2m'
  RED=$'\033[31m'
  GREEN=$'\033[32m'
  YELLOW=$'\033[33m'
  BLUE=$'\033[34m'
  RESET=$'\033[0m'
else
  BOLD=""; DIM=""; RED=""; GREEN=""; YELLOW=""; BLUE=""; RESET=""
fi

say()  { printf "%s\n" "$1"; }
ok()   { printf "${GREEN}✓${RESET} %s\n" "$1"; }
info() { printf "${BLUE}›${RESET} %s\n" "$1"; }
warn() { printf "${YELLOW}!${RESET} %s\n" "$1"; }
err()  { printf "${RED}✗${RESET} %s\n" "$1" >&2; }

# 1. Must be inside a git repo
if ! git rev-parse --git-dir > /dev/null 2>&1; then
  err "Not a git repository. Aborting."
  exit 1
fi

# 2. Anything to commit?
if git diff --quiet && git diff --cached --quiet && [ -z "$(git ls-files --others --exclude-standard)" ]; then
  warn "No changes to deploy. Working tree is clean."
  info "Current live URL: ${BOLD}${LIVE_URL}${RESET}"
  exit 0
fi

# 3. Show what will be committed
printf "\n${BOLD}Changes to deploy:${RESET}\n"
git status --short
printf "\n"

# 4. Get commit message — from $1 or prompt
MSG="${1:-}"
if [ -z "$MSG" ]; then
  printf "${BOLD}Commit message:${RESET} "
  read -r MSG
  if [ -z "$MSG" ]; then
    err "Commit message cannot be empty. Aborting."
    exit 1
  fi
fi

# 5. Stage, commit, push
info "Staging all changes…"
git add -A

info "Committing: \"${MSG}\""
git commit -m "$MSG"

info "Pushing to origin/main via SSH…"
git push origin main

printf "\n"
ok "${BOLD}Deployed.${RESET}"
printf "\n"
say "  ${DIM}Repo:${RESET} ${REPO_URL}"
say "  ${DIM}Live:${RESET} ${BOLD}${LIVE_URL}${RESET}"
printf "\n"
say "${DIM}GitHub Pages typically rebuilds within 30–90 seconds.${RESET}"
say "${DIM}Check build status: ${REPO_URL}/actions${RESET}"
