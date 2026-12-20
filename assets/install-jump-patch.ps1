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

# Marks we look for to tell whether a file is already patched.
$NAV_MARK = 'window.__hanaSessionNavigator'
$TAB_MARK = 'window.__tigexingSkipTab'
$STORE_MARK = 'window.__hanaStore'
$TAG = '<script src="modules/tigexing-jump.js"></script>'

# Exact 1.6.60-beta literals kept as a fallback for older renderers whose
# import graph does not expose the MediaPlaybackControls chunk.
$NAV_LEGACY_FROM = 'gs(window,vs())'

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

# The renderer bundle renames minified locals between Hana builds, but the
# navigator registration always looks like: <g>(window, <d>()) where <g> and
# <d> are import aliases from the MediaPlaybackControls chunk (g = register,
# d = create navigator). Resolve aliases from the main chunk's import list so
# the match does not depend on the minified names themselves.
function Find-NavMatch([string]$t) {
    $aliases = New-Object System.Collections.Generic.List[string]
    $imp = [regex]::Matches($t, 'import\{([^}]*)\}from"\./MediaPlaybackControls-[^"]+\.js"')
    if ($imp.Count -eq 1) {
        foreach ($part in ($imp[0].Groups[1].Value -split ',')) {
            $p = $part.Trim()
            if (-not $p) { continue }
            $bits = $p -split '\s+as\s+'
            $al = $p
            if ($bits.Count -eq 2) { $al = $bits[1].Trim() }
            if ($al -and -not $aliases.Contains($al)) { [void]$aliases.Add($al) }
        }
    }
    $found = $null
    foreach ($g in $aliases) {
        foreach ($d in $aliases) {
            if ($g -eq $d) { continue }
            $rx = [regex]::new('(?<![\w$])' + [regex]::Escape($g) + '\(window,\s*' + [regex]::Escape($d) + '\(\)\)')
            foreach ($m in $rx.Matches($t)) {
                if ($found) { return @{ ambiguous = $true } }
                $found = @{ g = $g; d = $d; value = $m.Value; index = $m.Index }
            }
        }
    }
    if ($found) { return $found }
    if ($t.Contains($NAV_LEGACY_FROM)) {
        $cnt = ([regex]::Matches($t, [regex]::Escape($NAV_LEGACY_FROM))).Count
        if ($cnt -eq 1) { return @{ g = 'gs'; d = 'vs'; value = $NAV_LEGACY_FROM; index = $t.IndexOf($NAV_LEGACY_FROM) } }
        return @{ ambiguous = $true }
    }
    return $null
}

# focus() ends with the page switch:
#   return <s>.uiSurfaceMode==="infinity"?<s>.setChalkboardActivePage(<x>):<s>.setCurrentTab("chat"),{...<v>,agentId:<v>.agentId}
# State variable and painted argument change their minified names per build.
function Find-TabMatch([string]$t) {
    $rx = [regex]::new('return ([A-Za-z_$][A-Za-z0-9_$]*)\.uiSurfaceMode==="infinity"\?\1\.setChalkboardActivePage\([^()]*\):\1\.setCurrentTab\("chat"\),\{\.\.\.')
    $ms = $rx.Matches($t)
    if ($ms.Count -eq 1) { return @{ value = $ms[0].Value } }
    if ($ms.Count -gt 1) { return @{ ambiguous = $true } }
    return $null
}

function Get-NavState([string]$dir) {
    $res = [pscustomobject]@{ patched = $false; file = $null; match = $null; ambiguous = $false }
    $assets = Join-Path $dir 'assets'
    if (-not (Test-Path -LiteralPath $assets)) { return $res }
    $files = @(Get-ChildItem -LiteralPath $assets -Filter '*.js' -File -ErrorAction SilentlyContinue)
    foreach ($f in $files) {
        $t = Read-Text $f.FullName
        if ($t.Contains($NAV_MARK)) { $res.patched = $true; $res.file = $f.FullName; return $res }
        if (-not $res.file) {
            $m = Find-NavMatch $t
            if ($m) {
                if ($m.ambiguous) { $res.ambiguous = $true; return $res }
                $res.file = $f.FullName
                $res.match = $m
            }
        }
    }
    return $res
}

function Get-TabState([string]$dir) {
    $res = [pscustomobject]@{ patched = $false; file = $null; match = $null; ambiguous = $false }
    $assets = Join-Path $dir 'assets'
    if (-not (Test-Path -LiteralPath $assets)) { return $res }
    $files = @(Get-ChildItem -LiteralPath $assets -Filter '*.js' -File -ErrorAction SilentlyContinue)
    foreach ($f in $files) {
        $t = Read-Text $f.FullName
        if ($t.Contains($TAB_MARK)) { $res.patched = $true; $res.file = $f.FullName; return $res }
        if (-not $res.file) {
            $m = Find-TabMatch $t
            if ($m) {
                if ($m.ambiguous) { $res.ambiguous = $true; return $res }
                $res.file = $f.FullName
                $res.match = $m
            }
        }
    }
    return $res
}

# The host store (zustand) is not on window. The navigator factory looks like:
#   function <f>(<x>=<store>,<y>=<focusFn>){ ... async focus(o,r){ ... <s>.uiSurfaceMode==="infinity" ... } }
# Anchor on the focus() tab switch, walk back to that factory declaration, and inject
# window.__hanaStore=<x>; right after its opening brace.
function Find-StoreMatch([string]$t) {
    $anchor = $t.IndexOf($TAB_MARK)
    if ($anchor -lt 0) {
        $tm = Find-TabMatch $t
        if (-not $tm) { return $null }
        if ($tm.ambiguous) { return @{ ambiguous = $true } }
        $anchor = $t.IndexOf($tm.value)
        if ($anchor -lt 0) { return $null }
    }
    $rx = [regex]::new('function ([A-Za-z_$][A-Za-z0-9_$]*)\(([A-Za-z_$][A-Za-z0-9_$]*)=([A-Za-z_$][A-Za-z0-9_$]*),([A-Za-z_$][A-Za-z0-9_$]*)=([A-Za-z_$][A-Za-z0-9_$]*)\)\{')
    $best = $null
    foreach ($m in $rx.Matches($t)) {
        if ($m.Index -ge $anchor) { break }
        $best = $m
    }
    if (-not $best) { return $null }
    $seg = $t.Substring($best.Index, $anchor - $best.Index)
    if (-not $seg.Contains('getState()')) { return $null }
    if (-not $seg.Contains('.activeServerConnection')) { return $null }
    if (-not $seg.Contains('async focus(')) { return $null }
    return @{ value = $best.Value; param = $best.Groups[2].Value; index = $best.Index }
}

function Get-StoreState([string]$dir) {
    $res = [pscustomobject]@{ patched = $false; file = $null; match = $null; ambiguous = $false }
    $assets = Join-Path $dir 'assets'
    if (-not (Test-Path -LiteralPath $assets)) { return $res }
    $files = @(Get-ChildItem -LiteralPath $assets -Filter '*.js' -File -ErrorAction SilentlyContinue)
    foreach ($f in $files) {
        $t = Read-Text $f.FullName
        if ($t.Contains($STORE_MARK)) { $res.patched = $true; $res.file = $f.FullName; return $res }
        if (-not $res.file) {
            $m = Find-StoreMatch $t
            if ($m) {
                if ($m.ambiguous) { $res.ambiguous = $true; return $res }
                $res.file = $f.FullName
                $res.match = $m
            }
        }
    }
    return $res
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
    $nav = Get-NavState $dir
    $tab = Get-TabState $dir
    $store = Get-StoreState $dir
    $htmlFile = Join-Path $dir 'index.html'
    $htmlOk = $false
    if (Test-Path -LiteralPath $htmlFile) { $htmlOk = (Read-Text $htmlFile).Contains($TAG) }
    $moduleOk = Test-Path -LiteralPath (Join-Path $dir 'modules\tigexing-jump.js')
    $installed = ($nav.patched -and $tab.patched -and $store.patched -and $htmlOk -and $moduleOk)
    $name = Split-Path $dir -Leaf
    $parts = $name.Split('-')
    $version = $name
    if ($parts.Length -ge 2) { $version = ($parts[0..1] -join '-') }
    return [pscustomobject]@{
        installed = $installed
        dir = $dir
        version = $version
        parts = [pscustomobject]@{
            navigator = $nav.patched
            skipTab = $tab.patched
            store = $store.patched
            index = $htmlOk
            module = $moduleOk
        }
        files = [pscustomobject]@{
            navigator = $nav.file
            skipTab = $tab.file
            store = $store.file
        }
        navState = $nav
        tabState = $tab
        storeState = $store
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
        $nav = $r.navState
        $tab = $r.tabState
        $store = $r.storeState
        if ($nav.ambiguous) { Emit @{ ok = $false; error = 'navigator hook target ambiguous (multiple candidates)'; dir = $dir }; exit 0 }
        if (-not $nav.file) { Emit @{ ok = $false; error = 'navigator hook target not found (Hana build changed?)'; dir = $dir }; exit 0 }
        if ($tab.ambiguous) { Emit @{ ok = $false; error = 'skip-tab hook target ambiguous (multiple candidates)'; dir = $dir }; exit 0 }
        if (-not $tab.file) { Emit @{ ok = $false; error = 'skip-tab hook target not found (Hana build changed?)'; dir = $dir }; exit 0 }
        if ($store.ambiguous) { Emit @{ ok = $false; error = 'store hook target ambiguous (multiple candidates)'; dir = $dir }; exit 0 }
        if (-not $store.file) { Emit @{ ok = $false; error = 'store hook target not found (Hana build changed?)'; dir = $dir }; exit 0 }

        # 1) navigator exposure: <g>(window, <d>()) -> attach the navigator on window too
        if (-not $nav.patched) {
            $p = $nav.file
            $t = Read-Text $p
            $v = $nav.match.value
            $g = $nav.match.g
            $d = $nav.match.d
            $cnt = ([regex]::Matches($t, [regex]::Escape($v))).Count
            if ($cnt -ne 1) { Emit @{ ok = $false; error = ('navigator hook target count is ' + $cnt); file = $p }; exit 0 }
            Backup-Once $p
            $newVal = '(window.__hanaSessionNavigator=' + $d + '(),' + $g + '(window,window.__hanaSessionNavigator))'
            Write-Text $p ($t.Replace($v, $newVal))
        }
        # 2) skip-tab switch around the focus page switch
        if (-not $tab.patched) {
            $p = $tab.file
            $t = Read-Text $p
            $v = $tab.match.value
            $prefix = 'return '
            $suffix = ',{...'
            if ((-not $v.StartsWith($prefix)) -or (-not $v.EndsWith($suffix))) {
                Emit @{ ok = $false; error = 'skip-tab hook shape unexpected'; file = $p }; exit 0
            }
            $expr = $v.Substring($prefix.Length, $v.Length - $prefix.Length - $suffix.Length)
            $cnt = ([regex]::Matches($t, [regex]::Escape($v))).Count
            if ($cnt -ne 1) { Emit @{ ok = $false; error = ('skip-tab hook target count is ' + $cnt); file = $p }; exit 0 }
            Backup-Once $p
            $newVal = 'return(window.__tigexingSkipTab?0:(' + $expr + ')),{...'
            Write-Text $p ($t.Replace($v, $newVal))
        }
        # 2b) store exposure: expose the host store hook so the jump module can open
        #     the casual page (page-casual:<agentId>) and the automation page.
        if (-not $store.patched) {
            $p = $store.file
            $t = Read-Text $p
            $v = $store.match.value
            $param = $store.match.param
            $cnt = ([regex]::Matches($t, [regex]::Escape($v))).Count
            if ($cnt -ne 1) { Emit @{ ok = $false; error = ('store hook target count is ' + $cnt); file = $p }; exit 0 }
            Backup-Once $p
            Write-Text $p ($t.Replace($v, ($v + 'window.__hanaStore=' + $param + ';')))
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
        $nav = $r.navState
        $tab = $r.tabState
        $store = $r.storeState
        $targets = @($nav.file, $tab.file, $store.file, (Join-Path $dir 'index.html')) | Where-Object { $_ } | Select-Object -Unique
        foreach ($p in $targets) {
            $bak = $p + '.bak-tigexing'
            if (Test-Path -LiteralPath $bak) {
                Copy-Item -LiteralPath $bak -Destination $p -Force
            } else {
                $t = Read-Text $p
                if ($p.EndsWith('.html')) {
                    if ($t.Contains(('    ' + $TAG + "`n"))) { $t = $t.Replace(('    ' + $TAG + "`n"), '') }
                    if ($t.Contains($TAG)) { $t = $t.Replace($TAG, '') }
                    Write-Text $p $t
                } else {
                    $t2 = $t
                    if ($p -eq $nav.file -and $nav.patched) {
                        $t2 = [regex]::Replace($t2, '\(window\.__hanaSessionNavigator=([A-Za-z_$][A-Za-z0-9_$]*)\(\),([A-Za-z_$][A-Za-z0-9_$]*)\(window,window\.__hanaSessionNavigator\)\)', '$2(window,$1())')
                    }
                    if ($p -eq $tab.file -and $tab.patched) {
                        $prefix = 'return(window.__tigexingSkipTab?0:('
                        $suffix = ')),{...'
                        $i = $t2.IndexOf($prefix)
                        if ($i -ge 0) {
                            $j = $t2.IndexOf($suffix, $i + $prefix.Length)
                            if ($j -ge 0) {
                                $expr = $t2.Substring($i + $prefix.Length, $j - ($i + $prefix.Length))
                                $t2 = $t2.Substring(0, $i) + 'return ' + $expr + ',{...' + $t2.Substring($j + $suffix.Length)
                            }
                        }
                    }
                    if ($p -eq $store.file -and $store.patched) {
                        $t2 = [regex]::Replace($t2, 'window\.__hanaStore=[A-Za-z_$][A-Za-z0-9_$]*;', '')
                    }
                    if ($t2 -ne $t) { Write-Text $p $t2 }
                }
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
