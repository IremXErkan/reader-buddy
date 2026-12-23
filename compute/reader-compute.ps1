<#
.SYNOPSIS
    Reader OCR bilgisayar işçisi: VPS'deki metin kuyruğunun "Bilgisayarım" işlerini (sayfaların metni, GPU) bu bilgisayarda işler.

.DESCRIPTION
    Parametresiz çalıştırılınca menü açılır. -Action ile doğrudan:
      Gui       Pencereli arayüz (kuyruk, başlat/durdur, otomatik izleme, ilerleme)
      Status    Kuyruğu göster (model yüklenmez)
      Run       Kuyruğu işle, boşalınca çık
      Watch     İş geldikçe işle (varsayılan 5 dakikada bir bakar)
      Retry     Hatalı işleri yeniden kuyruğa al
      Setup     compute\.venv ortamını (uv, CUDA PyTorch), local\node_modules'u ve Tesseract dil modellerini kur
      Shortcut  Masaüstüne "Reader OCR" kısayolu ekle
      Settings  compute\.env ayar dosyasını aç (yoksa örnekten oluştur)

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File compute\reader-compute.ps1 -Action Status
#>
[CmdletBinding()]
param(
    [ValidateSet('Menu', 'Gui', 'Status', 'Run', 'Watch', 'Retry', 'Setup', 'Shortcut', 'Settings')]
    [string]$Action = 'Menu',
    [double]$WatchMinutes = 5,
    [string]$EnvFile
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONUNBUFFERED = '1'
$ComputeDir = $PSScriptRoot
$RepoDir = Split-Path -Parent $ComputeDir
if (-not $EnvFile) { $EnvFile = Join-Path $ComputeDir '.env' }
# Tesseract languages the Dengeli level reads here (tessdata_fast: as accurate as tessdata_best on our test pages,
# twice as fast); the VPS installs the same set (vps/README.md).
$TesseractLanguages = @('eng', 'tur', 'deu', 'fra', 'spa', 'ita', 'por', 'rus', 'chi_sim', 'jpn', 'kor', 'ara', 'heb')

function Find-Python([switch]$Windowed) {
    $name = if ($Windowed) { 'pythonw.exe' } else { 'python.exe' }
    foreach ($candidate in @((Join-Path $ComputeDir ".venv\Scripts\$name"), (Join-Path $RepoDir "local\.venv-ocr\Scripts\$name"))) {
        if (Test-Path $candidate) { return $candidate }
    }
    return $null
}

function Assert-Ready {
    if (-not (Find-Python)) {
        Write-Host 'Python ortamı bulunamadı (compute\.venv veya local\.venv-ocr).' -ForegroundColor Yellow
        Write-Host 'Menüden "Kurulum" seçeneğini kullanın veya: reader-compute.ps1 -Action Setup'
        return $false
    }
    if (-not (Test-Path $EnvFile)) {
        Write-Host "Ayar dosyası yok: $EnvFile" -ForegroundColor Yellow
        Write-Host 'Menüden "Ayar dosyası" seçeneğiyle oluşturup VPS_URL (veya SSH_HOST) ve WORKER_SECRET girin.'
        return $false
    }
    return $true
}

function Invoke-Worker([string[]]$Arguments) {
    if (-not (Assert-Ready)) { return 1 }
    $python = Find-Python
    # Out-Host shows the worker's lines as they come instead of returning them.
    & $python (Join-Path $ComputeDir 'worker.py') --env-file $EnvFile @Arguments | Out-Host
    $code = $LASTEXITCODE
    switch ($code) {
        0 { Write-Host 'Bitti.' -ForegroundColor Green }
        130 { Write-Host 'Durduruldu.' -ForegroundColor Yellow }
        default { Write-Host "İşçi hata ile bitti (çıkış kodu $code)." -ForegroundColor Red }
    }
    return $code
}

function Start-Gui([switch]$Watch) {
    if (-not (Find-Python)) { [void](Assert-Ready); return }
    $python = Find-Python -Windowed
    if (-not $python) { $python = Find-Python }
    $arguments = @("`"$(Join-Path $ComputeDir 'gui.py')`"", '--env-file', "`"$EnvFile`"")
    if ($Watch) { $arguments += '--watch' }
    Start-Process -FilePath $python -ArgumentList $arguments -WorkingDirectory $RepoDir
}

function Open-Settings {
    if (-not (Test-Path $EnvFile)) {
        Copy-Item (Join-Path $ComputeDir '.env.example') $EnvFile
        Write-Host "Örnekten oluşturuldu: $EnvFile"
    }
    Start-Process notepad.exe -ArgumentList "`"$EnvFile`""
}

function Install-Environment {
    $uv = Get-Command uv -ErrorAction SilentlyContinue
    if (-not $uv) {
        Write-Host 'uv bulunamadı. Kurulum: https://docs.astral.sh/uv/getting-started/installation/' -ForegroundColor Red
        return
    }
    $venv = Join-Path $ComputeDir '.venv'
    $python = Join-Path $venv 'Scripts\python.exe'
    if (-not (Test-Path $python)) { & uv venv --python 3.12.14 $venv; if ($LASTEXITCODE) { return } }
    & uv pip install --python $python --index-url https://download.pytorch.org/whl/cu128 -r (Join-Path $ComputeDir 'cuda-requirements.txt')
    if ($LASTEXITCODE) { return }
    & uv pip install --python $python -r (Join-Path $ComputeDir 'requirements.txt')
    if ($LASTEXITCODE) { return }
    # The text of the pages is made by the shared Node pipeline (local/text-layer); it runs GLM-OCR in this environment.
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Write-Host 'Node.js 22 veya 24 gerekli: https://nodejs.org (kurduktan sonra Kurulum''u yeniden çalıştırın).' -ForegroundColor Red
        return
    }
    if (-not (Test-Path (Join-Path $RepoDir 'local\node_modules\pdf-lib'))) {
        & npm --prefix (Join-Path $RepoDir 'local') ci --omit=dev
        if ($LASTEXITCODE) { return }
    }
    if (-not (Get-Command tesseract -ErrorAction SilentlyContinue) -and -not (Test-Path (Join-Path $env:LOCALAPPDATA 'Programs\Tesseract-OCR\tesseract.exe'))) {
        Write-Host 'Not: Dengeli düzey için Tesseract gerekir (En yüksek düzey gerektirmez): https://github.com/UB-Mannheim/tesseract/wiki' -ForegroundColor Yellow
    }
    # Tesseract's languages for the Dengeli level (the same set as the VPS): tessdata_fast models in compute\tessdata,
    # which worker.py uses when TESSDATA_DIR is not set. More languages: put <code>.traineddata files in that folder.
    $tessdata = Join-Path $ComputeDir 'tessdata'
    New-Item -ItemType Directory -Force $tessdata | Out-Null
    foreach ($language in $TesseractLanguages) {
        $model = Join-Path $tessdata "$language.traineddata"
        if (Test-Path $model) { continue }
        Write-Host "Tesseract dil modeli indiriliyor: $language"
        try {
            Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/tesseract-ocr/tessdata_fast/raw/main/$language.traineddata" -OutFile "$model.part"
            Move-Item -Force "$model.part" $model
        } catch {
            Remove-Item -Force -ErrorAction SilentlyContinue "$model.part"
            Write-Host "$language indirilemedi: $($_.Exception.Message)" -ForegroundColor Red
        }
    }
    Write-Host 'Kurulum tamam. Modeller ilk işte indirilir/yüklenir.' -ForegroundColor Green
}

function New-DesktopShortcut {
    $desktop = [Environment]::GetFolderPath('Desktop')
    $path = Join-Path $desktop 'Reader OCR.lnk'
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($path)
    $shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`" -Action Gui"
    $shortcut.WorkingDirectory = $RepoDir
    $shortcut.Description = 'Reader OCR bilgisayar işçisi'
    $shortcut.IconLocation = (Join-Path $env:SystemRoot 'System32\shell32.dll') + ',15'
    $shortcut.Save()
    Write-Host "Kısayol oluşturuldu: $path" -ForegroundColor Green
}

function Show-Menu {
    while ($true) {
        Write-Host ''
        Write-Host '=== Reader OCR · Bilgisayar işçisi ===' -ForegroundColor Cyan
        Write-Host '[1] Pencereli arayüzü aç'
        Write-Host '[2] Kuyruğu göster'
        Write-Host '[3] Kuyruğu işle (boşalınca kapanır)'
        Write-Host "[4] İş geldikçe işle ($WatchMinutes dakikada bir bak)"
        Write-Host '[5] Hatalı işleri yeniden kuyruğa al'
        Write-Host '[6] Ayar dosyası (.env)'
        Write-Host '[7] Kurulum (compute\.venv)'
        Write-Host '[8] Masaüstü kısayolu oluştur'
        Write-Host '[0] Çıkış'
        switch (Read-Host 'Seçim') {
            '1' { Start-Gui }
            '2' { [void](Invoke-Worker @('--status')) }
            '3' { [void](Invoke-Worker @()) }
            '4' { [void](Invoke-Worker @('--watch', "$WatchMinutes")) }
            '5' { [void](Invoke-Worker @('--retry-failed')) }
            '6' { Open-Settings }
            '7' { Install-Environment }
            '8' { New-DesktopShortcut }
            '0' { return }
            default { Write-Host 'Geçersiz seçim.' -ForegroundColor Yellow }
        }
    }
}

switch ($Action) {
    'Menu' { Show-Menu }
    'Gui' { Start-Gui }
    'Status' { exit (Invoke-Worker @('--status')) }
    'Run' { exit (Invoke-Worker @()) }
    'Watch' { exit (Invoke-Worker @('--watch', "$WatchMinutes")) }
    'Retry' { exit (Invoke-Worker @('--retry-failed')) }
    'Setup' { Install-Environment }
    'Shortcut' { New-DesktopShortcut }
    'Settings' { Open-Settings }
}
