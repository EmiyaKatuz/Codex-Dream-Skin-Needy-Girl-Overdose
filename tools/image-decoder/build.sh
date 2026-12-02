#!/usr/bin/env bash
# Build with Zig 0.12.0-dev.1286+cc394431a (LLVM 17). Wuffs is MIT-licensed.
set -eu
root="$(cd "$(dirname "$0")/../.." && pwd)"
src="$(mktemp -d)"
trap 'rm -rf "$src"' EXIT
curl --fail --silent --show-error --location \
  'https://raw.githubusercontent.com/google/wuffs/1580465ff7ccf53d93b80b363f02b5425df48fad/release/c/wuffs-v0.4.c' \
  -o "$src/wuffs-v0.4.c"
(cd "$src" && echo '458066457347bd6d9bc3c906aa8292bea4488577727569ddd9436fdd89d5f04d  wuffs-v0.4.c' | shasum -a 256 -c -)
zig cc -target wasm32-wasi -U__SIZEOF_INT128__ -mbulk-memory -O2 -I"$src" \
  -c "$root/tools/image-decoder/validate.c" -o "$src/validate.o"
zig cc -target wasm32-wasi -mbulk-memory -fno-builtin-calloc -O2 -c "$root/tools/image-decoder/arena.c" -o "$src/arena.o"
zig wasm-ld --no-entry --strip-all --export=malloc --export=validate --export=reset_arena --import-memory \
  "$src/arena.o" "$src/validate.o" -o "$root/runtime/image-decoder.wasm"
chmod 644 "$root/runtime/image-decoder.wasm"
node "$root/tools/sync-runtime-assets.mjs"
