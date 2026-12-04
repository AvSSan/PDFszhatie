@echo off
setlocal
cd /d "%~dp0"

if exist ".venv\Scripts\python.exe" set "PDF_PYTHON=%CD%\.venv\Scripts\python.exe"
if not defined PDF_PYTHON if exist "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe" set "PDF_PYTHON=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe"
if not defined PDF_PYTHON for /f "delims=" %%P in ('where python.exe 2^>nul') do if not defined PDF_PYTHON set "PDF_PYTHON=%%P"
if not defined PDF_PYTHON (
    echo Install Python 3.10 or newer and add it to PATH.
    pause
    exit /b 1
)

"%PDF_PYTHON%" app.py --check-dependencies >nul 2>nul
if errorlevel 1 (
    echo Installing or repairing PyMuPDF...
    "%PDF_PYTHON%" -m pip install --prefix .deps --ignore-installed --only-binary=:all: -r requirements.txt
    if errorlevel 1 (
        pause
        exit /b 1
    )
)

"%PDF_PYTHON%" app.py --open %*
if errorlevel 1 (
    pause
    exit /b 1
)
