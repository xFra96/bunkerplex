# BunkerPlex - aggiornamento da GitHub. Lo lancia l'aiutante (Agente.ps1) quando
# l'aggiornamento si chiede dall'app, e "Installa BunkerPlex.bat", che controlla
# se c'e' qualcosa di nuovo prima di installare.
#
# Scarica dal repository indicato in strumenti\aggiornamenti.json:
#   - i file del programma (server, script, sorgenti delle app).
# Le app (telefoni, TV) si aggiornano da sole dalle loro release su GitHub: le
# copie in apk\ per la prima installazione le rinnova il server per conto suo.
# Non tocca mai: catalogo (data), .env, chiave di firma, token.
#
# Il repository puo' essere privato. L'accesso viene preso, nell'ordine, da:
#   1. variabile d'ambiente BUNKERPLEX_GITHUB_TOKEN;
#   2. file strumenti\github-token.txt (un token di sola lettura);
#   3. GitHub CLI, se su questo PC e' installato e collegato (gh auth login).
# Non serve avere git installato.
#
#   -Check      controlla soltanto: esce con 10 se c'e' un aggiornamento,
#               0 se e' tutto aggiornato, 2 se manca l'accesso, 1 se non riesce.
#   -NoRestart  non riallinea il server alla fine (lo fa chi l'ha chiamato).
#   -Auto       senza domande: lo usa l'aiutante (Agente.ps1) quando
#               l'aggiornamento parte dalla TV, dal browser o da solo.
#               Esce con 0 se e' andato bene, 1 se no, 2 se manca l'accesso,
#               3 se c'e' gia' un aggiornamento in corso.
#
# Alla fine il server viene sempre riallineato: se i file che decidono come
# gira il contenitore (server\, Dockerfile, pacchetti, docker-compose.yml) non
# sono quelli con cui e' acceso, Docker ricostruisce l'immagine (scaricando
# anche la versione nuova di Python di base) e lo riaccende.
#
# Solo caratteri ASCII in questo file (PowerShell 5 lo legge senza indicazioni).

param([switch]$Check, [switch]$NoRestart, [switch]$Auto)

if ($env:BUNKERPLEX_AUTO) { $Auto = $true }

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
try {
    [Net.ServicePointManager]::SecurityProtocol =
        [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch { }

$cfgFile = Join-Path $PSScriptRoot 'aggiornamenti.json'
$stateFile = Join-Path $PSScriptRoot 'versione.json'
$tokenFile = Join-Path $PSScriptRoot 'github-token.txt'

function Say($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }

function Ask($question) {
    if ($Auto) { return $false }
    $answer = Read-Host "$question [S/N]"
    return $answer -match '^\s*[sSyY]'
}

# Un aggiornamento alla volta su questo PC (a mano, dall'aiutante, da "Installa")
if (-not $Check) {
    $script:lock = New-Object System.Threading.Mutex($false, 'Local\BunkerPlexAggiorna')
    try { $free = $script:lock.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $free = $true }
    if (-not $free) {
        Write-Host ''
        Write-Host ' C''e'' gia'' un aggiornamento di BunkerPlex in corso su questo PC.' -ForegroundColor Yellow
        exit 3
    }
}

function Fail($lines, $code = 1) {
    if (-not $Check) {
        Write-Host ''
        foreach ($line in $lines) { Write-Host " $line" -ForegroundColor Yellow }
    }
    exit $code
}

# ------------------------------------------------------------ impostazioni

if (-not (Test-Path -LiteralPath $cfgFile)) { Fail @('Manca strumenti\aggiornamenti.json: non so da dove aggiornare.') }
try { $cfg = Get-Content -LiteralPath $cfgFile -Raw | ConvertFrom-Json } catch { Fail @('strumenti\aggiornamenti.json non e'' leggibile.') }
$repo = "$($cfg.repo)".Trim()
$branch = if ($cfg.branch) { "$($cfg.branch)".Trim() } else { 'main' }
if ($repo -notmatch '^[\w.-]+/[\w.-]+$') { Fail @('In strumenti\aggiornamenti.json manca "repo" (es. utente/BunkerPlex).') }

$state = $null
if (Test-Path -LiteralPath $stateFile) {
    try { $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json } catch { }
}

# ------------------------------------------------------------ accesso a GitHub

function Get-Token {
    if ($env:BUNKERPLEX_GITHUB_TOKEN) { return $env:BUNKERPLEX_GITHUB_TOKEN.Trim() }
    if (Test-Path -LiteralPath $tokenFile) {
        foreach ($line in Get-Content -LiteralPath $tokenFile) {
            $t = "$line".Trim()
            if ($t -and -not $t.StartsWith('#')) { return $t }
        }
    }
    if (Get-Command gh -ErrorAction SilentlyContinue) {
        try {
            $t = (& gh auth token 2>$null | Out-String).Trim()
            if ($LASTEXITCODE -eq 0 -and $t) { return $t }
        } catch { }
    }
    return ''
}
$script:token = Get-Token

# Senza un token proprio si passa dal servizio account (server\cloud.json), che ha
# l'accesso al repository privato: i PC degli amici non devono configurare niente.
function Get-Cloud {
    if ($env:BUNKERPLEX_CLOUD) { return $env:BUNKERPLEX_CLOUD.Trim().TrimEnd('/') }
    try {
        $c = Get-Content -LiteralPath (Join-Path $root 'server\cloud.json') -Raw | ConvertFrom-Json
        return "$($c.url)".Trim().TrimEnd('/')
    } catch { return '' }
}
$script:cloud = Get-Cloud

function Api($path, $accept = 'application/vnd.github+json', $outFile = $null) {
    $headers = @{ 'Accept' = $accept; 'X-GitHub-Api-Version' = '2022-11-28' }
    if ($script:token) { $headers['Authorization'] = "Bearer $script:token" }
    if (-not $script:token -and $script:cloud) {
        $url = "$($script:cloud)/aggiornamenti/$path"
    } else {
        $url = "https://api.github.com/repos/$repo/$path"
    }
    if ($outFile) {
        Invoke-WebRequest -Uri $url -Headers $headers -UserAgent 'BunkerPlex-updater' -UseBasicParsing `
            -OutFile $outFile -TimeoutSec 900 -ErrorAction Stop
    } else {
        $wait = if ($Check) { 8 } else { 30 }
        Invoke-RestMethod -Uri $url -Headers $headers -UserAgent 'BunkerPlex-updater' -UseBasicParsing `
            -TimeoutSec $wait -ErrorAction Stop
    }
}

function Http-Status($err) {
    try { return [int]$err.Exception.Response.StatusCode } catch { return 0 }
}

function Get-RemoteCommit {
    return (Api "commits/$branch" 'application/vnd.github.sha' | Out-String).Trim()
}

# Il repository privato risponde "non trovato" a chi non ha l'accesso.
$remoteSha = $null
for ($try = 0; $try -lt 2 -and -not $remoteSha; $try++) {
    try {
        $remoteSha = Get-RemoteCommit
    } catch {
        $status = Http-Status $_
        if ($status -notin 401, 403, 404) {
            Fail @('Non riesco a raggiungere GitHub: manca Internet?', "($($_.Exception.Message))")
        }
        if ($Check) { Write-Output 'ACCESSO'; exit 2 }
        if ($Auto) { Fail @("GitHub non da' accesso a $repo da questo PC.") 2 }
        if ($try -gt 0) { Fail @('GitHub rifiuta ancora l''accesso: controlla il token e riprova.') 2 }
        Say ''
        if ($script:token) {
            Say "GitHub non da' accesso a $repo con le credenziali di questo PC" Yellow
            Say '(token scaduto, oppure senza permesso su questo repository).' Yellow
        } else {
            Say "Il repository degli aggiornamenti ($repo) e' privato" Yellow
            Say 'e questo PC non ha ancora l''accesso.' Yellow
        }
        Say ''
        Say 'Incolla qui un token di GitHub di sola lettura (fine-grained, permesso'
        Say '"Contents: Read-only"). Resta salvato in strumenti\github-token.txt,'
        Say 'quindi sul disco esterno vale per tutti i PC. Oppure premi INVIO per uscire'
        Say 'e collega questo PC con GitHub CLI: gh auth login'
        $pasted = (Read-Host 'Token').Trim()
        if (-not $pasted) { exit 2 }
        [System.IO.File]::WriteAllText($tokenFile, "$pasted`r`n")
        $script:token = $pasted
    }
}
if ($remoteSha -notmatch '^[0-9a-f]{40}$') { Fail @('Risposta di GitHub non valida.') }

# ------------------------------------------------------------ cosa c'e' di nuovo

# Copia di sviluppo (cartella .git): i file li aggiorna git, non questo script,
# altrimenti git vedrebbe come "modificati a mano" tutti i file scaricati.
$gitCopy = Test-Path -LiteralPath (Join-Path $root '.git')
$haveGit = [bool](Get-Command git -ErrorAction SilentlyContinue)

# "git.exe" e non "git": PowerShell non distingue maiuscole e minuscole, quindi
# una funzione di nome Git che chiama "git" richiamerebbe se stessa all'infinito.
function Git { & git.exe -c 'safe.directory=*' @args }

$codeUpdate = $false
if ($gitCopy) {
    if ($haveGit) {
        # Aggiornato (o piu' avanti) se il commit di GitHub e' gia' nella storia locale
        Git merge-base --is-ancestor $remoteSha HEAD 2>$null | Out-Null
        $codeUpdate = $LASTEXITCODE -ne 0
    }
} else {
    $codeUpdate = (-not $state) -or ($state.commit -ne $remoteSha)
}


if ($Check) {
    if ($codeUpdate) {
        Write-Output "E' disponibile un aggiornamento di BunkerPlex (il programma)."
        exit 10
    }
    exit 0
}

$nothingNew = -not $codeUpdate
if ($nothingNew) {
    Say ''
    Say 'Da GitHub non c''e'' niente di nuovo da scaricare.' Green
    if ($gitCopy -and -not $haveGit) {
        Say '(Questa e'' la copia di sviluppo e su questo PC non c''e'' git: non posso controllare il programma da qui.)'
    }
}

# ------------------------------------------------------------ file del programma

# Mai toccati, qualunque cosa arrivi da GitHub
function Is-Protected($rel) {
    $r = $rel -replace '/', '\'
    if ($r -match '(^|\\)\.\.(\\|$)' -or [System.IO.Path]::IsPathRooted($r)) { return $true }
    if ($r -match '^(data|apk|\.git|(app\\)?android\\(out|keystore))(\\|$)') { return $true }
    return $r -in '.env', 'docker-compose.override.yml', 'strumenti\github-token.txt', 'strumenti\versione.json',
        'strumenti\agente.json', 'strumenti\richiesta-aggiornamento.json', 'strumenti\esito-aggiornamento.json',
        'strumenti\aggiornamento.log', 'strumenti\migrazioni.json'
}

function Same-File($a, $b) {
    if ((Get-Item -LiteralPath $a).Length -ne (Get-Item -LiteralPath $b).Length) { return $false }
    return (Get-FileHash -LiteralPath $a -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $b -Algorithm SHA256).Hash
}

function Update-Files {
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('bunkerplex-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    try {
        Say 'Scarico il programma da GitHub...'
        $zip = Join-Path $tmp 'p.zip'
        Api "zipball/$remoteSha" 'application/vnd.github+json' $zip
        Expand-Archive -LiteralPath $zip -DestinationPath (Join-Path $tmp 'x') -Force -ErrorAction Stop
        $src = (Get-ChildItem -LiteralPath (Join-Path $tmp 'x') -Directory | Select-Object -First 1).FullName
        if (-not $src -or -not (Test-Path -LiteralPath (Join-Path $src 'strumenti\Aggiorna.ps1'))) {
            throw 'il pacchetto scaricato non sembra BunkerPlex'
        }

        $files = @()
        $changed = @()
        foreach ($f in Get-ChildItem -LiteralPath $src -Recurse -File -Force) {
            $rel = $f.FullName.Substring($src.Length + 1)
            if (Is-Protected $rel) { continue }
            $files += $rel
            $dest = Join-Path $root $rel
            if ((Test-Path -LiteralPath $dest -PathType Leaf) -and (Same-File $f.FullName $dest)) { continue }
            $dir = Split-Path -Parent $dest
            if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
            Copy-Item -LiteralPath $f.FullName -Destination "$dest.nuovo" -Force -ErrorAction Stop
            $changed += $dest
        }
        # Prima tutti accanto, poi lo scambio, tutto insieme: se il disco si riempie o si
        # stacca a meta' resta il programma di prima, non meta' vecchio e meta' nuovo
        foreach ($dest in $changed) { Move-Item -LiteralPath "$dest.nuovo" -Destination $dest -Force -ErrorAction Stop }

        # File che nella versione nuova non esistono piu': si tolgono solo quelli
        # arrivati da un aggiornamento precedente, mai file tuoi.
        $removed = 0
        if ($state -and $state.files) {
            foreach ($old in @($state.files)) {
                if (($files -contains $old) -or (Is-Protected $old)) { continue }
                $gone = Join-Path $root $old
                if (Test-Path -LiteralPath $gone -PathType Leaf) {
                    Remove-Item -LiteralPath $gone -Force -ErrorAction SilentlyContinue
                    $removed++
                }
            }
        }

        $new = [ordered]@{ commit = $remoteSha; date = (Get-Date).ToString('s'); files = $files }
        [System.IO.File]::WriteAllText($stateFile, ($new | ConvertTo-Json -Depth 3))
        Say "Programma aggiornato: $($changed.Count) file nuovi o cambiati, $removed tolti." Green
        return $true
    } catch {
        Say "Aggiornamento del programma non riuscito: $($_.Exception.Message)" Yellow
        Say 'Non e'' cambiato niente: puoi riprovare quando vuoi.' Yellow
        return $false
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# I messaggi di git vanno nel racconto (aggiornamento.log) ma non alla fine: le ultime
# righe sono quelle che la TV mostra quando qualcosa non va, e devono spiegare in italiano.
function Git-Quiet {
    $out = @(Git @args 2>&1 | ForEach-Object { "$_" })
    $code = $LASTEXITCODE
    foreach ($line in $out) { if ($line.Trim()) { Say "  git: $line" DarkGray } }
    return $code
}

function Update-Git {
    Say 'Questa e'' la copia di sviluppo: aggiorno con git...'
    if ((Git-Quiet fetch -q origin $branch) -ne 0) {
        Say 'git non riesce a scaricare da GitHub: manca l''accesso di git al repository.' Yellow
        return $false
    }
    $remote = "origin/$branch"
    $dirty = @(Git status --porcelain --untracked-files=no)
    $cur = "$(Git rev-parse --abbrev-ref HEAD)".Trim()
    if ($cur -ne $branch) {
        # Su un branch di lavoro (per esempio quello di una pull request). Se tutto
        # quello che contiene e' gia' su GitHub, anche unito in un solo commit
        # ("squash"), si torna su $branch; se no si lascia stare, per non perdere niente.
        # Prova di unione senza toccare i file: se non aggiunge niente, e' gia' tutto la'.
        $merged = "$(Git merge-tree --write-tree $remote HEAD 2>$null | Select-Object -First 1)".Trim()
        $there = "$(Git rev-parse "$remote^{tree}")".Trim()
        if (-not $merged -or $merged -ne $there) {
            Say "Questa copia e' sul branch $cur, con modifiche che non sono ancora su GitHub." Yellow
            Say "Pubblicale (unisci la pull request o usa Pubblica aggiornamento.bat), poi riprova." Yellow
            return $false
        }
        if ($dirty) {
            Say "Questa copia e' sul branch $cur e ha file modificati a mano: salvali o annullali, poi riprova." Yellow
            return $false
        }
        Git show-ref -q --verify "refs/heads/$branch"
        $code = if ($LASTEXITCODE -eq 0) { Git-Quiet checkout -q $branch } else { Git-Quiet checkout -q -b $branch $remote }
        if ($code -ne 0) {
            Say "Non riesco a tornare sul branch ${branch}: leggi i messaggi di git qui sopra." Yellow
            return $false
        }
        Say "Il branch $cur e' gia' tutto su GitHub: torno su $branch."
    }
    if ((Git-Quiet merge --ff-only -q $remote) -ne 0) {
        # Storia di GitHub riscritta (stessi cambiamenti, commit diversi): se ogni
        # commit di qui c'e' gia' su GitHub con lo stesso contenuto, non c'e' niente
        # da perdere. Si tiene una copia di sicurezza e si va sulla versione di GitHub.
        $own = @(Git cherry $remote HEAD 2>$null | Where-Object { "$_" -like '+*' })
        if (-not $dirty -and $LASTEXITCODE -eq 0 -and $own.Count -eq 0) {
            $backup = 'backup/prima-del-riallineamento-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
            Git branch $backup HEAD 2>$null | Out-Null
            if ((Git-Quiet reset --hard -q $remote) -eq 0) {
                Say "La storia su GitHub e' stata riscritta: questa copia ora e' uguale a GitHub (copia di prima nel branch $backup)."
                return $true
            }
        }
        if ($dirty) {
            Say 'Ci sono file modificati a mano che l''aggiornamento cambierebbe: salvali o annullali, poi riprova.' Yellow
        } else {
            Say "Questa copia ha commit che non sono su GitHub: pubblicali (Pubblica aggiornamento.bat), poi riprova." Yellow
        }
        return $false
    }
    return $true
}

Say ''
$codeDone = $false
if ($codeUpdate) {
    if ($gitCopy) { $codeDone = Update-Git } else { $codeDone = Update-Files }
}

# ------------------------------------------------------------ server Docker
# Il server gira dentro Docker con i file con cui e' stato acceso. Se non sono
# quelli di adesso (aggiornamento appena scaricato, git pull fatto a mano,
# aggiornamento fatto dal server da solo ma con Dockerfile o pacchetti nuovi)
# si ricostruisce l'immagine e si riaccende il contenitore: "Installa" fa tutto,
# compresi dischi e controlli.
$failed = $codeUpdate -and -not $codeDone
if (-not $NoRestart) {
    . (Join-Path $PSScriptRoot 'Impronta.ps1')
    $running = Get-ImprontaServer
    if ($null -eq $running) {
        if ($codeDone) { Say 'Il server e'' spento: la versione nuova parte quando Docker lo riaccende.' }
    } elseif ($running -eq (Get-Impronta $root)) {
        Say 'Il server Docker e'' gia'' allineato a questa versione.' Green
    } else {
        Say ''
        Say 'Allineo il server Docker alla versione nuova (immagine e pacchetti)...' Cyan
        $env:BUNKERPLEX_NO_UPDATE = '1'
        $env:BUNKERPLEX_NO_PAUSE = '1'
        $env:BUNKERPLEX_NO_BROWSER = '1'
        $env:BUNKERPLEX_PULL = '1'
        # Installa potrebbe a sua volta voler aggiornare: il lucchetto va lasciato prima
        try { $script:lock.ReleaseMutex() } catch { }
        & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'Installa.ps1')
        if ($LASTEXITCODE -ne 0) { exit 1 }
    }
}
if ($failed) { exit 1 }
exit 0
