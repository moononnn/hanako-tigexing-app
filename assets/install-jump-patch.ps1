# tigexing-app: host-side patch for click-notification-to-session jumping.
# Installs a tiny script into Hana's renderer directory so clicking a tigexing
# toast can focus the right session even when no tigexing page is open.
#
# Pure ASCII on purpose: Windows PowerShell 5.1 reads BOM-less UTF-8 with the
# ANSI code page and Chinese comments can swallow the next newline.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-jump-patch.ps1 -HanaHome <path> -Action status|install|uninstall
# Last stdout line: TXSPATCH:{json}

param(
    [Parameter(Mandatory = $true)][string]$HanaHome,
    [ValidateSet('status', 'install', 'uninstall')][string]$Action = 'status'
)

$ErrorActionPreference = 'Stop'
$MAGIC = 'TXSPATCH:'

$NAV_FROM = 'gs(window,vs())'
$NAV_TO = '(window.__hanaSessionNavigator=vs(),gs(window,window.__hanaSessionNavigator))'
$TAB_FROM = 'return i.uiSurfaceMode==="infinity"?i.setChalkboardActivePage(vi):i.setCurrentTab("chat"),{...a,agentId:r.agentId}'
$TAB_TO = 'return(window.__tigexingSkipTab?0:(i.uiSurfaceMode==="infinity"?i.setChalkboardActivePage(vi):i.setCurrentTab("chat"))),{...a,agentId:r.agentId}'
$TAG = '<script src="modules/tigexing-jump.js"></script>'

$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Emit($obj) {
    Write-Output ($MAGIC + ($obj | ConvertTo-Json -Compress -Depth 6))
}

function Read-Text([string]$p) {
    [System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8)
}

function Write-Text([string]$p, [string]$t) {
    [System.IO.File]::WriteAllText($p, $t, $script:Utf8NoBom)
}

function Backup-Once([string]$file) {
    $bak = $file + '.bak-tigexing'
    if (-not (Test-Path -LiteralPath $bak)) {
        Copy-Item -LiteralPath $file -Destination $bak -Force
    }
}

function Find-RendererDir([string]$homeDir) {
    $root = Join-Path $homeDir 'artifacts\renderer'
    if (-not (Test-Path -LiteralPath $root)) { return $null }
    $dirs = @(Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
    foreach ($d in $dirs) {
        $idx = Join-Path $d.FullName 'index.html'
        $assets = Join-Path $d.FullName 'assets'
        if ((Test-Path -LiteralPath $idx) -and (Test-Path -LiteralPath $assets)) { return $d.FullName }
    }
    return $null
}

function Reflect([string]$dir) {
    $assets = Join-Path $dir 'assets'
    $navFile = $null; $tabFile = $null
    $navOk = $false; $tabOk = $false
    if (Test-Path -LiteralPath $assets) {
        foreach ($f in @(Get-ChildItem -LiteralPath $assets -Filter '*.js' -File -ErrorAction SilentlyContinue)) {
            $t = Read-Text $f.FullName
            if ($t.Contains($NAV_TO)) { $navOk = $true; if (-not $navFile) { $navFile = $f.FullName } }
            elseif ($t.Contains($NAV_FROM)) { if (-not $navFile) { $navFile = $f.FullName } }
            if ($t.Contains($TAB_TO)) { $tabOk = $true; if (-not $tabFile) { $tabFile = $f.FullName } }
            elseif ($t.Contains($TAB_FROM)) { if (-not $tabFile) { $tabFile = $f.FullName } }
        }
    }
    $htmlFile = Join-Path $dir 'index.html'
    $htmlOk = $false
    if (Test-Path -LiteralPath $htmlFile) { $htmlOk = (Read-Text $htmlFile).Contains($TAG) }
    $moduleOk = Test-Path -LiteralPath (Join-Path $dir 'modules\tigexing-jump.js')
    $installed = ($navOk -and $tabOk -and $htmlOk -and $moduleOk)
    $name = Split-Path $dir -Leaf
    $parts = $name.Split('-')
    $version = $name
    if ($parts.Length -ge 2) { $version = ($parts[0..1] -join '-') }
    return [pscustomobject]@{
        installed = $installed
        dir = $dir
        version = $version
        parts = [pscustomobject]@{
            navigator = $navOk
            skipTab = $tabOk
            index = $htmlOk
            module = $moduleOk
        }
        files = [pscustomobject]@{
            navigator = $navFile
            skipTab = $tabFile
        }
    }
}

try {
    $dir = Find-RendererDir $HanaHome
    if (-not $dir) {
        Emit @{ ok = $false; error = 'renderer directory not found'; hanaHome = $HanaHome }
        exit 0
    }

    if ($Action -eq 'status') {
        $r = Reflect $dir
        Emit @{ ok = $true; action = 'status'; installed = $r.installed; dir = $r.dir; version = $r.version; parts = $r.parts }
        exit 0
    }

    if ($Action -eq 'install') {
        $r = Reflect $dir
        if (-not $r.files.navigator) { Emit @{ ok = $false; error = 'navigator hook target not found (Hana build changed?)'; dir = $dir }; exit 0 }
        if (-not $r.files.skipTab) { Emit @{ ok = $false; error = 'skip-tab hook target not found (Hana build changed?)'; dir = $dir }; exit 0 }

        # 1) navigator exposure
        if (-not $r.parts.navigator) {
            $p = $r.files.navigator
            $t = Read-Text $p
            $cnt = ([regex]::Matches($t, [regex]::Escape($NAV_FROM))).Count
            if ($cnt -ne 1) { Emit @{ ok = $false; error = ('navigator needle count is ' + $cnt); file = $p }; exit 0 }
            Backup-Once $p
            Write-Text $p ($t.Replace($NAV_FROM, $NAV_TO))
        }
        # 2) skip-tab switch around the focus page switch
        if (-not $r.parts.skipTab) {
            $p = $r.files.skipTab
            $t = Read-Text $p
            $cnt = ([regex]::Matches($t, [regex]::Escape($TAB_FROM))).Count
            if ($cnt -ne 1) { Emit @{ ok = $false; error = ('skipTab needle count is ' + $cnt); file = $p }; exit 0 }
            Backup-Once $p
            Write-Text $p ($t.Replace($TAB_FROM, $TAB_TO))
        }
        # 3) index.html script tag
        if (-not $r.parts.index) {
            $p = Join-Path $dir 'index.html'
            $t = Read-Text $p
            Backup-Once $p
            if ($t.Contains('</body>')) { $t = $t.Replace('</body>', ('    ' + $TAG + "`n</body>")) }
            else { $t = $t + "`n" + $TAG + "`n" }
            Write-Text $p $t
        }
        # 4) module js
        $src = Join-Path $PSScriptRoot 'tigexing-jump.js'
        if (-not (Test-Path -LiteralPath $src)) { Emit @{ ok = $false; error = ('module source missing: ' + $src) }; exit 0 }
        $modDir = Join-Path $dir 'modules'
        if (-not (Test-Path -LiteralPath $modDir)) { New-Item -ItemType Directory -Path $modDir -Force | Out-Null }
        Copy-Item -LiteralPath $src -Destination (Join-Path $modDir 'tigexing-jump.js') -Force

        $r2 = Reflect $dir
        Emit @{ ok = $true; action = 'install'; installed = $r2.installed; dir = $r2.dir; version = $r2.version; parts = $r2.parts }
        exit 0
    }

    if ($Action -eq 'uninstall') {
        $r = Reflect $dir
        $targets = @($r.files.navigator, $r.files.skipTab, (Join-Path $dir 'index.html')) | Where-Object { $_ }
        foreach ($p in $targets) {
            $bak = $p + '.bak-tigexing'
            if (Test-Path -LiteralPath $bak) {
                Copy-Item -LiteralPath $bak -Destination $p -Force
            } else {
                $t = Read-Text $p
                if ($p.EndsWith('.html')) {
                    if ($t.Contains(('    ' + $TAG + "`n"))) { $t = $t.Replace(('    ' + $TAG + "`n"), '') }
                    if ($t.Contains($TAG)) { $t = $t.Replace($TAG, '') }
                } else {
                    $t = $t.Replace($NAV_TO, $NAV_FROM).Replace($TAB_TO, $TAB_FROM)
                }
                Write-Text $p $t
            }
        }
        $mod = Join-Path $dir 'modules\tigexing-jump.js'
        if (Test-Path -LiteralPath $mod) { Remove-Item -LiteralPath $mod -Force }
        $r2 = Reflect $dir
        Emit @{ ok = $true; action = 'uninstall'; installed = $r2.installed; dir = $r2.dir; version = $r2.version; parts = $r2.parts }
        exit 0
    }
} catch {
    Emit @{ ok = $false; error = ([string]$_.Exception.Message) }
    exit 0
}
