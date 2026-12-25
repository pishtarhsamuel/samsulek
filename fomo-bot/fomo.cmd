@echo off
if "%LOCALAPPDATA%"=="" (
  echo LOCALAPPDATA is not set. Nothing was started.
  exit /b 2
)
for %%C in (setup start pair kill reset-halt) do if "%~1"=="%%C" goto run
if "%~1"=="check" goto check
echo Use: .\fomo check, setup, start, pair, kill or reset-halt
exit /b 2
:check
node --frozen-intrinsics --disallow-code-generation-from-strings --disable-sigusr1 "%~dp0tests\tools\pc-check.ts" --data "%LOCALAPPDATA%\fomo-bot\data"
exit /b %ERRORLEVEL%
:run
node --frozen-intrinsics --disallow-code-generation-from-strings --disable-sigusr1 "%~dp0src\cli\%~1.ts" --data "%LOCALAPPDATA%\fomo-bot\data" %2 %3
exit /b %ERRORLEVEL%
