#!/bin/bash

# Shared cross-process lock for active-theme publication and renderer apply.

THEME_SWITCH_LOCK=""
THEME_SWITCH_LOCK_TOKEN=""
THEME_SWITCH_LOCK_OWNED="false"

# Keep the state directory as the shell's cwd throughout this transaction.
# Walk the canonical user path without following links and verify that it
# names the same open directory before using Darwin's volume/file-ID path.
pin_existing_theme_state_root() {
  local original="$STATE_ROOT"
  cd -P -- "$original" || return 1
  STATE_ROOT="$(/usr/bin/perl -MFcntl=O_RDONLY,O_DIRECTORY,O_NOFOLLOW -e '
    my ($path) = @ARGV;
    my @cwd = stat(".");
    $path =~ s{^/(var|tmp)/}{/private/$1/};
    chdir("/") or die;
    for my $part (split m{/}, substr($path, 1)) {
      die if $part eq "." || $part eq ".." || $part eq "";
      sysopen(my $fd, $part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or die;
      chdir($fd) or die;
    }
    my @expected = stat(".");
    die unless @expected && $expected[0] == $cwd[0] && $expected[1] == $cwd[1];
    print "/.vol/$cwd[0]/$cwd[1]";
  ' "$original")" || return 1
  [ "$STATE_ROOT" -ef . ] || return 1
  STATE_PATH="$STATE_ROOT/state.json"
  OPERATION_STATE_PATH="$STATE_ROOT/operation-state.plist"
  OPERATION_ACK_PATH="$STATE_ROOT/operation-control-ack.json"
  INJECTOR_ERROR_LOG="/dev/stderr"
}

remove_theme_switch_lock_directory() {
  /usr/bin/perl -MFcntl=O_RDONLY,O_DIRECTORY,O_NOFOLLOW -e '
    my ($path) = @ARGV;
    sysopen(my $fd, $path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or die;
    chdir($fd) or die;
    for my $name ("owner", "token") { unlink($name) or die if -e $name || -l $name; }
    my @held = stat($fd); my @entry = lstat($path);
    die unless @entry && $entry[0] == $held[0] && $entry[1] == $held[1];
    rmdir($path) or die;
  ' "$1"
}

theme_switch_lock_age_seconds() {
  local lock="$1"
  local modified=""
  local now=""
  modified="$(/usr/bin/stat -f '%m' "$lock" 2>/dev/null || true)"
  now="$(/bin/date '+%s')"
  case "$modified" in ''|*[!0-9]*) return 1 ;; esac
  [ "$now" -ge "$modified" ] || return 1
  /usr/bin/expr "$now" - "$modified"
}

write_theme_switch_lock_identity() {
  local lock="$1"
  local token="$2"
  /usr/bin/perl -MFcntl=O_RDONLY,O_DIRECTORY,O_NOFOLLOW,O_WRONLY,O_CREAT,O_EXCL -e '
    my ($path, $owner, $token) = @ARGV;
    sysopen(my $dir, $path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or die;
    chdir($dir) or die;
    for my $entry (["owner", $owner], ["token", $token]) {
      sysopen(my $file, $entry->[0], O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or die;
      print {$file} "$entry->[1]\n" or die;
      close($file) or die;
    }
  ' "$lock" "$$" "$token"
}

acquire_theme_switch_lock() {
  local token="$1"
  local owner=""
  local age=""
  local reap=""
  operation_token_is_valid "$token" || fail "Theme switch lock token is invalid."
  ensure_state_root
  THEME_SWITCH_LOCK="$STATE_ROOT/.theme-switch.lock"
  THEME_SWITCH_LOCK_TOKEN="$token"

  if ! (umask 077; /bin/mkdir "$THEME_SWITCH_LOCK") 2>/dev/null; then
    [ -d "$THEME_SWITCH_LOCK" ] && [ ! -L "$THEME_SWITCH_LOCK" ] \
      || fail "Theme switch lock is not a regular private directory."
    if [ -f "$THEME_SWITCH_LOCK/owner" ] && [ ! -L "$THEME_SWITCH_LOCK/owner" ]; then
      owner="$(/bin/cat "$THEME_SWITCH_LOCK/owner" 2>/dev/null || true)"
    fi
    case "$owner" in ''|*[!0-9]*) owner="" ;; esac
    if [ -n "$owner" ] && /bin/kill -0 "$owner" 2>/dev/null; then
      fail "Another theme switch is still running."
    fi
    if [ -z "$owner" ]; then
      age="$(theme_switch_lock_age_seconds "$THEME_SWITCH_LOCK" 2>/dev/null || true)"
      case "$age" in ''|*[!0-9]*) fail "Another theme switch is initializing." ;; esac
      [ "$age" -ge 600 ] || fail "Another theme switch is initializing."
    fi
    reap="$STATE_ROOT/.theme-switch.reap.$$"
    [ ! -e "$reap" ] && [ ! -L "$reap" ] || fail "Could not reserve stale-lock cleanup path."
    /usr/bin/perl -e 'rename($ARGV[0], $ARGV[1]) or die' "$THEME_SWITCH_LOCK" "$reap" || fail "Could not retire a stale theme switch lock."
    if ! (umask 077; /bin/mkdir "$THEME_SWITCH_LOCK") 2>/dev/null; then
      remove_theme_switch_lock_directory "$reap"
      fail "Another theme switch started concurrently."
    fi
    remove_theme_switch_lock_directory "$reap"
  fi

  THEME_SWITCH_LOCK_OWNED="true"
  if ! write_theme_switch_lock_identity "$THEME_SWITCH_LOCK" "$token"; then
    release_theme_switch_lock
    fail "Could not publish the theme switch lock identity."
  fi
}

assert_inherited_theme_switch_lock() {
  local token="$1"
  local expected_owner="$2"
  local owner=""
  local stored_token=""
  ensure_state_root
  THEME_SWITCH_LOCK="$STATE_ROOT/.theme-switch.lock"
  [ -d "$THEME_SWITCH_LOCK" ] && [ ! -L "$THEME_SWITCH_LOCK" ] \
    || fail "The inherited theme switch transaction lock is missing."
  [ -f "$THEME_SWITCH_LOCK/owner" ] && [ ! -L "$THEME_SWITCH_LOCK/owner" ] \
    && [ -f "$THEME_SWITCH_LOCK/token" ] && [ ! -L "$THEME_SWITCH_LOCK/token" ] \
    || fail "The inherited theme switch transaction identity is invalid."
  owner="$(/bin/cat "$THEME_SWITCH_LOCK/owner" 2>/dev/null || true)"
  stored_token="$(/bin/cat "$THEME_SWITCH_LOCK/token" 2>/dev/null || true)"
  [ "$owner" = "$expected_owner" ] && /bin/kill -0 "$owner" 2>/dev/null \
    && [ "$stored_token" = "$token" ] \
    || fail "The inherited theme switch transaction no longer owns the lock."
}

release_theme_switch_lock() {
  [ "$THEME_SWITCH_LOCK_OWNED" = "true" ] || return 0
  if [ -n "${THEME_SWITCH_LOCK:-}" ] && [ -d "$THEME_SWITCH_LOCK" ] \
    && [ ! -L "$THEME_SWITCH_LOCK" ] \
    && [ -f "$THEME_SWITCH_LOCK/owner" ] && [ ! -L "$THEME_SWITCH_LOCK/owner" ] \
    && [ -f "$THEME_SWITCH_LOCK/token" ] && [ ! -L "$THEME_SWITCH_LOCK/token" ] \
    && [ "$(/bin/cat "$THEME_SWITCH_LOCK/owner" 2>/dev/null || true)" = "$$" ] \
    && [ "$(/bin/cat "$THEME_SWITCH_LOCK/token" 2>/dev/null || true)" = "$THEME_SWITCH_LOCK_TOKEN" ]; then
    remove_theme_switch_lock_directory "$THEME_SWITCH_LOCK"
  fi
  THEME_SWITCH_LOCK_OWNED="false"
}
