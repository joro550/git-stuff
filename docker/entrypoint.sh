#!/bin/sh
# Lets the container run as any user ID (docker run --user "$(id -u):$(id -g)").
# ssh refuses to run for a user ID without an /etc/passwd entry, and reads keys from that entry's
# home folder, so register the current ID with home /data (where ~/.ssh and ~/.gitconfig are mounted).
set -e
if ! whoami >/dev/null 2>&1; then
  echo "gitstuff:x:$(id -u):$(id -g):gitstuff:/data:/bin/sh" >> /etc/passwd
fi
exec node /app/bin/gitstuff.js "$@"
