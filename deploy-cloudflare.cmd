@echo off
setlocal EnableExtensions
pushd "%~dp0"
if errorlevel 1 (
  echo ERROR: Could not enter the repository directory.
  exit /b 1
)

set "DEPLOY_MODE=deploy"
if "%~1"=="" goto args_ok
if /I "%~1"=="--dry-run" (
  if "%~2"=="" (
    set "DEPLOY_MODE=dry-run"
    goto args_ok
  )
)
echo ERROR: Unknown or extra arguments.
echo Usage: deploy-cloudflare.cmd [--dry-run]
popd
exit /b 2

:args_ok
echo Installing locked root dependencies...
call npm.cmd ci
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" goto failed

if /I "%DEPLOY_MODE%"=="dry-run" goto dry_run
echo Deploying with the repository's local Wrangler. Wrangler runs the configured build first...
call npm.cmd run deploy
set "RESULT=%ERRORLEVEL%"
goto completed

:dry_run
echo Running Wrangler dry-run only...
call npm.cmd exec -- wrangler deploy --dry-run
set "RESULT=%ERRORLEVEL%"
goto completed

:failed
if "%RESULT%"=="0" set "RESULT=1"
echo ERROR: Command failed with exit code %RESULT%.
popd
exit /b %RESULT%

:completed
popd
exit /b %RESULT%
