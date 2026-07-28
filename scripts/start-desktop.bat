@echo off
REM Launches the LowScramble desktop GUI in dev mode. The Electron main process
REM auto-spawns its own local daemon child (packages/daemon/dist/index.js) — see
REM apps/desktop/electron/localDaemon.ts. That auto-spawn is dev-mode only
REM (app.isPackaged short-circuits it), so a packaged .exe cannot self-start the
REM daemon yet; this dev-mode launch is the reliable "just works" path until
REM packaged-build daemon bundling is built.
REM
REM `npm run desktop`'s own `predesktop` hook builds core/ipc/daemon first (tsc's
REM incremental cache keeps that fast when nothing changed) — without it, a first
REM run or a stale dist/ used to leave localDaemon.ts silently unable to find the
REM daemon entry point (a console.warn only, no visible error).
cd /d "%~dp0.."
call npm run desktop
if errorlevel 1 (
  echo.
  echo LowScramble failed to start - see the error above.
  pause
)
