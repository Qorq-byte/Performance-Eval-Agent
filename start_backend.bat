@echo off
setlocal
set "PYTHON_EXE=%~dp0.venv\Scripts\python.exe"
if not exist "%PYTHON_EXE%" (
    echo Project Python missing. Create .venv with Python 3.13 and install requirements.txt.
    exit /b 1
)
set "CHECK_DB="
if /i "%~1"=="--check-db" set "CHECK_DB=--check-db"
if not "%~1"=="" if /i not "%~1"=="--check" if not defined CHECK_DB (
    echo Usage: start_backend.bat [--check ^| --check-db]
    exit /b 2
)
pushd "%~dp0" || exit /b 1
"%PYTHON_EXE%" -m backend.diagnostics %CHECK_DB%
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" (
    echo Startup check failed. If .venv moved, recreate it and reinstall requirements.txt.
    goto :finish
)
if not "%~1"=="" goto :finish
"%PYTHON_EXE%" -m backend.main
set "RESULT=%ERRORLEVEL%"
:finish
popd
exit /b %RESULT%
