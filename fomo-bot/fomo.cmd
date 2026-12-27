@echo off
if "%LOCALAPPDATA%"=="" (
  echo LOCALAPPDATA is not set. Nothing was started.
  exit /b 2
)
for %%C in (setup start pair kill reset-halt) do if "%~1"=="%%C" goto run
if "%~1"=="check" goto check
if "%~1"=="report" goto report
echo Use: .\fomo check, setup, start, pair, report, kill or reset-halt
exit /b 2
:check
node --frozen-intrinsics --disallow-code-generation-from-strings --disable-sigusr1 "%~dp0tests\tools\pc-check.ts" --data "%LOCALAPPDATA%\fomo-bot\data"
exit /b %ERRORLEVEL%
:report
node --frozen-intrinsics --disallow-code-generation-from-strings --disable-sigusr1 "%~dp0tests\tools\pc-report.ts" --data "%LOCALAPPDATA%\fomo-bot\data"
exit /b %ERRORLEVEL%
:run
node --frozen-intrinsics --disallow-code-generation-from-strings --disable-sigusr1 "%~dp0src\cli\%~1.ts" --data "%LOCALAPPDATA%\fomo-bot\data" %2 %3
exit /b %ERRORLEVEL%
