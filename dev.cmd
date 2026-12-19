@echo off
setlocal
rem One-command local dev: install deps if missing, build Rust sidecar (incremental), start dev.
rem Usage: run `dev.cmd` at repo root. Same flow as README "Quick start (developers)".
cd /d "%~dp0"
if not exist desktop\node_modules (
  pnpm --dir desktop install || exit /b 1
)
cargo build --manifest-path app\core\Cargo.toml --bin nova-core || exit /b 1
pnpm --dir desktop dev
