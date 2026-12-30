#!/bin/sh
# Build tetris.wasm from tetris_core.c with clang (no emscripten needed).
set -e
cd "$(dirname "$0")"
clang --target=wasm32 -nostdlib -O3 -fvisibility=hidden \
  -Wl,--no-entry -Wl,--export-memory -Wl,--export-dynamic -Wl,--strip-all \
  -o tetris.wasm tetris_core.c
ls -l tetris.wasm
