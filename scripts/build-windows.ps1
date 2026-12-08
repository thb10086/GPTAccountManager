$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

Write-Host "==> 1/5 检查 Node.js 与 Python 环境..." -ForegroundColor Cyan
node -v

$pyCmd = $null
$pyArgs = @()
if (Get-Command py -ErrorAction SilentlyContinue) {
  & py -3.12 --version *> $null
  if ($LASTEXITCODE -eq 0) {
    $pyCmd = "py"
    $pyArgs = @("-3.12")
  } else {
    $pyCmd = "py"
    $pyArgs = @("-3")
  }
} elseif (Get-Command python -ErrorAction SilentlyContinue) {
  $pyCmd = "python"
} else {
  throw "未检测到 Python 3.10+，请先安装 Python 3.12（勾选 Add python.exe to PATH）后重试。"
}
& $pyCmd @pyArgs --version

Write-Host "==> 2/5 安装前端与 Electron 依赖..." -ForegroundColor Cyan
npm ci

Write-Host "==> 3/5 准备 Python 打包虚拟环境 (login-service/.venv)..." -ForegroundColor Cyan
if (-not (Test-Path "login-service\.venv\Scripts\python.exe")) {
  & $pyCmd @pyArgs -m venv login-service\.venv
}
$venvPy = "login-service\.venv\Scripts\python.exe"
& $venvPy -m pip install --upgrade pip
& $venvPy -m pip install --upgrade -r login-service\requirements-build.txt

Write-Host "==> 4/5 校验打包依赖与核心单测..." -ForegroundColor Cyan
& $venvPy -c "import PyInstaller, curl_cffi, fastapi, psycopg, certifi; from curl_cffi import requests as r; s = r.Session(impersonate='chrome136'); s.close(); print('curl_cffi:', curl_cffi.__version__, 'chrome136 OK')"
& "login-service\.venv\Scripts\pytest.exe" login-service\tests\ -q

Write-Host "==> 5/5 清理旧产物并打包 Windows x64 安装包 (PG 17.10 + Launcher + PyInstaller + NSIS)..." -ForegroundColor Cyan
if (Test-Path "login-service\build") { Remove-Item -Recurse -Force "login-service\build" }
if (Test-Path "login-service\dist") { Remove-Item -Recurse -Force "login-service\dist" }
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
npm run package

Write-Host "`n打包完成！Windows 安装包（开箱即用，无需目标机安装 Python/PG/浏览器）:" -ForegroundColor Green
Get-ChildItem -Path "release" -Filter "*.exe" | ForEach-Object {
  Write-Host ("  " + $_.FullName + " (" + [math]::Round($_.Length / 1MB, 1) + " MB)") -ForegroundColor Green
}
