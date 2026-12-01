# RAGStation installer for Windows (Windows PowerShell 5.1 or PowerShell 7, Docker Desktop with Compose 2.20 or newer).
# The twin of install.sh (macOS, Linux): the same questions, the same .env.
#
# Asks which vector databases, embedding models and (optionally) chat models you want, writes .env next to
# docker-compose.yml, downloads and starts only what you chose and prints the setup code of the first admin. Nothing
# is downloaded before the questions are answered. Run it again to add a database or a model; it keeps what is
# installed. `powershell -ExecutionPolicy Bypass -File .\install.ps1 -Help` lists the options.
#
# Keep this file ASCII and free of PowerShell 7 syntax (no ternary, &&, ||, ??, ?.): Windows PowerShell 5.1 runs it too.
[CmdletBinding(PositionalBinding = $false)]
param(
  [string[]]$Stores = @(),
  [string[]]$Models = @(),
  [string[]]$ChatModels = @(),
  [string]$Ollama = '',
  [string]$CaBundle = '',
  [switch]$NoCa,
  [switch]$Build,
  [switch]$Yes,
  [switch]$DryRun,
  [switch]$ListModels,
  [switch]$Help,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest = @()
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

$StoresAll = @('chroma', 'qdrant', 'pgvector', 'weaviate', 'milvus', 'lancedb')
# Databases with a container of their own; each has a compose profile of the same name. Chroma has no profile: it runs
# unless docker-compose.no-chroma.yml is among the compose files (COMPOSE_FILE in .env), which takes it away from
# Docker altogether (no image, no container). LanceDB runs inside the backend.
$ContainerStores = @('qdrant', 'pgvector', 'weaviate', 'milvus')
$ManagedProfiles = @('qdrant', 'pgvector', 'weaviate', 'milvus', 'ollama')
$OllamaDockerUrl = 'http://ollama:11434/v1'
$OllamaHostUrl = 'http://host.docker.internal:11434/v1'
# Asked by the TLS check: the Hugging Face API, a file of the built-in model (it redirects to the CDN that serves the
# large files) and, when Ollama models are chosen, the Ollama registry.
$TlsCheckUrls = @('https://huggingface.co/api/models?limit=1', 'https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/main/onnx/model_quantized.onnx')
$TlsCheckOllamaUrl = 'https://registry.ollama.ai/v2/'
# The files of a built-in model, as the backend reads them from ./models/<model> (requiredFiles in
# src/embeddings/models.ts, and the tokenizer's settings), and where they come from.
$BuiltinModelFiles = @('config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx', 'onnx/model_quantized.onnx_data')
$ModelFilesUrl = 'https://huggingface.co'
# The image -Build makes from this folder, unless .env names another one (RAGSTATION_IMAGE). It never carries the
# name of the official image.
$LocalImage = 'ragstation:local'
$OfficialImage = 'ghcr.io/kmkarakaya/ragstation'
$NoChromaFile = 'docker-compose.no-chroma.yml'
$CaComposeFile = 'docker-compose.ca.yml'
$CaBundleFile = 'ca-bundle.pem'

# Windows has curl.exe (`curl` alone is an alias of Invoke-WebRequest in Windows PowerShell).
$IsWin = ($env:OS -eq 'Windows_NT')
$Curl = 'curl'
$NullFile = '/dev/null'
if ($IsWin) {
  $Curl = 'curl.exe'
  $NullFile = 'NUL'
}
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$OrigPwd = (Get-Location).Path
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Show-Usage {
  $text = @'
Usage: powershell -ExecutionPolicy Bypass -File .\install.ps1 [options]

Without options it asks. Options answer the questions in advance:

  -Stores LIST       vector databases, names or numbers (e.g. 1,3 or chroma,pgvector):
                     1 chroma, 2 qdrant, 3 pgvector, 4 weaviate, 5 milvus, 6 lancedb
  -Models LIST       embedding models, numbers or names from the list (e.g. 1,2); none = no model
  -ChatModels LIST   chat models for written answers, numbers or names from their list (e.g. 1); none = search only
  -Ollama WHERE      docker (Ollama in a container, CPU) or host (the Ollama already running on this computer)
  -CaBundle FILE     give the containers this CA bundle (networks with TLS inspection)
  -NoCa              do not check for TLS inspection
  -Build             build the backend image from this folder (a clone of the repository) instead of pulling the
                     official one: as ragstation:local, or as the image .env names already (RAGSTATION_IMAGE);
                     .env keeps the choice.
  -Yes               ask nothing: what is not given keeps its current value, else the default (models: the built-in
                     one on the first run, none on a later run)
  -DryRun            print the .env and the commands instead of writing and running them
  -ListModels        print the model list (tab-separated) and exit
  -Help              this text

A database is never removed: one installed before stays installed (its collections need it). Models that were
downloaded stay as well. What was not chosen is never downloaded: no image, no model file.
'@
  Write-Host $text
}

function Say([string]$Text) { Write-Host $Text }
function Warn([string]$Text) { [Console]::Error.WriteLine('Warning: ' + $Text) }
function Leave([int]$Code) {
  Set-Location -LiteralPath $OrigPwd
  exit $Code
}
function Die([string]$Text) {
  [Console]::Error.WriteLine('Error: ' + $Text)
  Leave 1
}
trap {
  Set-Location -LiteralPath $OrigPwd
  break
}

# "1, Chroma;3" -> $script:Items = 1 chroma 3
function Split-List([string]$Text) {
  $script:Items = @($Text.ToLowerInvariant() -split '[,;\s]+' | Where-Object { $_ -ne '' })
}

if ($Help) {
  Show-Usage
  exit 0
}
if ($Rest.Count -gt 0) { Die ('unknown option: ' + $Rest[0] + ' (install.ps1 -Help lists them)') }
$optStores = ($Stores -join ',')
$optModels = ($Models -join ',')
$optChat = ($ChatModels -join ',')
$optOllama = $Ollama.ToLowerInvariant()
if ($optOllama -ne '' -and $optOllama -ne 'docker' -and $optOllama -ne 'host') { Die ('-Ollama is docker or host, not: ' + $Ollama) }

Set-Location -LiteralPath $ScriptDir
if (-not (Test-Path -LiteralPath (Join-Path $ScriptDir 'docker-compose.yml') -PathType Leaf)) {
  Die 'docker-compose.yml is missing: keep install.ps1 in the folder of docker-compose.yml.'
}

# ---- the model catalogs ----
function Get-Field($Object, [string]$Name) { # a field of a catalog entry, '' when it has none
  $property = $Object.PSObject.Properties[$Name]
  if ($null -eq $property -or $null -eq $property.Value) { return '' }
  return [string]$property.Value
}
function Read-Catalog([string]$Path) { # -> $script:CatalogModels
  $script:CatalogModels = @()
  $catalog = [System.IO.File]::ReadAllText((Join-Path $ScriptDir $Path)) | ConvertFrom-Json
  if ($null -ne $catalog.PSObject.Properties['models']) { $script:CatalogModels = @($catalog.models) }
}
$CatalogModels = @()
$CatalogDir = ''
if (Test-Path -LiteralPath (Join-Path $ScriptDir 'catalog/embedding-models.json') -PathType Leaf) {
  $CatalogDir = 'catalog/'
} elseif (-not (Test-Path -LiteralPath (Join-Path $ScriptDir 'embedding-models.json') -PathType Leaf)) {
  Die 'catalog/embedding-models.json is missing next to install.ps1.'
}
$CatalogPath = $CatalogDir + 'embedding-models.json'
Read-Catalog $CatalogPath
$EmbeddingModels = @($CatalogModels)
if ($EmbeddingModels.Count -eq 0) { Die ('no models in ' + $CatalogPath + '.') }
# Chat models (optional, all of them Ollama models): the same kind of file next to the other one.
$ChatCatalogPath = $CatalogDir + 'chat-models.json'
$ChatCatalog = @()
if (Test-Path -LiteralPath (Join-Path $ScriptDir $ChatCatalogPath) -PathType Leaf) {
  Read-Catalog $ChatCatalogPath
  $ChatCatalog = @($CatalogModels)
}

if ($ListModels) {
  for ($i = 0; $i -lt $EmbeddingModels.Count; $i++) {
    $m = $EmbeddingModels[$i]
    $row = @([string]($i + 1), (Get-Field $m 'id'), (Get-Field $m 'provider'), (Get-Field $m 'model'),
      (Get-Field $m 'downloadMb'), (Get-Field $m 'contextTokens'), (Get-Field $m 'label'))
    Say ($row -join "`t")
  }
  Leave 0
}

# ---- native commands ----
# A program's errors must not stop the script (in Windows PowerShell a redirected error line does, under 'Stop'): these
# two run it with 'Continue' and look at its exit code.
function Test-Native { # runs a program, shows nothing -> $true when it succeeded
  param([string]$Command, [string[]]$Arguments = @())
  $ErrorActionPreference = 'Continue'
  try {
    $null = & $Command @Arguments 2>&1
    return ($LASTEXITCODE -eq 0)
  } catch {
    return $false
  }
}
$Captured = @()
$CapturedOk = $false
function Get-Native { # runs a program -> $script:Captured, the lines it printed (its errors are hidden), and $script:CapturedOk
  param([string]$Command, [string[]]$Arguments = @())
  $ErrorActionPreference = 'Continue'
  $script:Captured = @()
  $script:CapturedOk = $false
  try {
    $script:Captured = @(& $Command @Arguments 2>$null | ForEach-Object { [string]$_ })
    $script:CapturedOk = ($LASTEXITCODE -eq 0)
  } catch {
    $script:Captured = @()
  }
}
function Test-Program([string]$Name) {
  return ($null -ne (Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue))
}
# Runs a command (its output goes to the screen), or prints it in a dry run -> $script:StepOk.
$StepOk = $true
function Invoke-Step {
  param([string]$Command, [string[]]$Arguments = @())
  $script:StepOk = $true
  if ($DryRun) {
    Say ('+ ' + $Command + ' ' + ($Arguments -join ' '))
    return
  }
  & $Command @Arguments
  $script:StepOk = ($LASTEXITCODE -eq 0)
}

# ---- prerequisites ----
if (-not $DryRun) {
  if (-not (Test-Program 'docker')) { Die 'Docker is not installed (README, Level 1, says how).' }
  if (-not (Test-Native 'docker' @('compose', 'version'))) { Die 'docker compose is missing: install Docker Compose v2.' }
  if (-not (Test-Native 'docker' @('info'))) { Die 'Docker is not running: start Docker Desktop and try again.' }
  if (-not (Test-Program $Curl)) { Die ($Curl + ' is needed (Windows 10 and newer have it).') }
  Get-Native 'docker' @('compose', 'version', '--short')
  $composeVersion = ''
  if ($CapturedOk -and $Captured.Count -gt 0) { $composeVersion = $Captured[0].Trim() -replace '^v', '' }
  $versionParts = @($composeVersion -split '\.')
  if ($versionParts.Count -lt 2 -or $versionParts[0] -notmatch '^[0-9]+$' -or $versionParts[1] -notmatch '^[0-9]+$') {
    Warn ('unknown Docker Compose version (' + $composeVersion + '); 2.20 or newer is needed.')
  } else {
    $composeMajor = [int]$versionParts[0]
    $composeMinor = [int]$versionParts[1]
    if ($composeMajor -lt 2 -or ($composeMajor -eq 2 -and $composeMinor -lt 20)) {
      Die ('Docker Compose ' + $composeVersion + ' is too old: 2.20 or newer is needed.')
    }
  }
}

# ---- files: UTF-8 without a byte order mark, lines ending in LF (what Docker and the containers read) ----
function Write-Lines([string]$Name, [string[]]$Lines = @()) {
  $text = ''
  if ($Lines.Count -gt 0) { $text = ($Lines -join "`n") + "`n" }
  [System.IO.File]::WriteAllText((Join-Path $ScriptDir $Name), $text, $Utf8)
}
function Write-ComposeFile([string]$Name, [string[]]$Lines) { # a dry run only says so
  if ($DryRun) { Say ('+ (write ' + $Name + ')') } else { Write-Lines $Name $Lines }
}

# ---- .env: changed in memory, written before the docker commands; lines that are not ours stay as they are ----
$EnvPath = Join-Path $ScriptDir '.env'
$EnvLines = New-Object 'System.Collections.Generic.List[string]'
if (Test-Path -LiteralPath $EnvPath -PathType Leaf) {
  $envText = [System.IO.File]::ReadAllText($EnvPath) -replace "`r`n", "`n"
  if ($envText.EndsWith("`n")) { $envText = $envText.Substring(0, $envText.Length - 1) }
  if ($envText -ne '') {
    foreach ($envLine in ($envText -split "`n")) { $EnvLines.Add($envLine) }
  }
} else {
  $EnvLines.Add('# RAGStation machine settings (.env.example lists them all). Written by install.ps1: run it again to add')
  $EnvLines.Add('# vector databases or models. After a change by hand, run `docker compose up -d` again.')
  $EnvLines.Add('')
}

function Get-KeyPattern([string]$Key) { return '^[ \t]*(export[ \t]+)?' + [regex]::Escape($Key) + '=' }

function Get-EnvValue([string]$Key) {
  $pattern = Get-KeyPattern $Key
  $line = $null
  foreach ($candidate in $script:EnvLines) {
    if ([regex]::IsMatch($candidate, $pattern)) { $line = $candidate }
  }
  if ($null -eq $line) { return '' }
  $value = $line.Substring($line.IndexOf('=') + 1)
  if ($value.EndsWith("`r")) { $value = $value.Substring(0, $value.Length - 1) }
  if ($value.Length -ge 2 -and $value.StartsWith('"') -and $value.EndsWith('"')) {
    return $value.Substring(1, $value.Length - 2)
  }
  if ($value.Length -ge 2 -and $value.StartsWith("'") -and $value.EndsWith("'")) {
    return $value.Substring(1, $value.Length - 2)
  }
  return [regex]::Replace($value, '\s#.*$', '')
}

function Set-EnvValue([string]$Key, [string]$Value) {
  if ($Value.Contains("'")) { Die ('a value with a single quote cannot go into .env: ' + $Value) }
  if ([regex]::IsMatch($Value, '[^A-Za-z0-9_./:,@+=-]')) { $Value = "'" + $Value + "'" }
  $pattern = Get-KeyPattern $Key
  $next = New-Object 'System.Collections.Generic.List[string]'
  $done = $false
  foreach ($candidate in $script:EnvLines) {
    if ([regex]::IsMatch($candidate, $pattern)) {
      if (-not $done) {
        $next.Add($Key + '=' + $Value)
        $done = $true
      }
    } else {
      $next.Add($candidate)
    }
  }
  if (-not $done) { $next.Add($Key + '=' + $Value) }
  $script:EnvLines = $next
}

function Remove-EnvValue([string]$Key) {
  $pattern = Get-KeyPattern $Key
  $next = New-Object 'System.Collections.Generic.List[string]'
  foreach ($candidate in $script:EnvLines) {
    if (-not [regex]::IsMatch($candidate, $pattern)) { $next.Add($candidate) }
  }
  $script:EnvLines = $next
}

$EnvBackedUp = $false
function Save-Env {
  if ($DryRun) { return }
  $text = ''
  if ($script:EnvLines.Count -gt 0) { $text = ($script:EnvLines.ToArray() -join "`n") + "`n" }
  if (Test-Path -LiteralPath $EnvPath -PathType Leaf) {
    $now = [System.Convert]::ToBase64String([System.IO.File]::ReadAllBytes($EnvPath))
    if ($now -ceq [System.Convert]::ToBase64String($Utf8.GetBytes($text))) { return }
    if (-not $script:EnvBackedUp) {
      Copy-Item -LiteralPath $EnvPath -Destination ($EnvPath + '.bak') -Force
      $script:EnvBackedUp = $true
    }
  }
  [System.IO.File]::WriteAllText($EnvPath, $text, $Utf8)
}

function Read-Answer([string]$Prompt, [string]$Default) { # the default with -Yes, for an empty answer or at end of input
  if ($Yes) { return $Default }
  Write-Host -NoNewline $Prompt
  $answer = [Console]::In.ReadLine()
  if ([string]::IsNullOrEmpty($answer)) { return $Default }
  return $answer
}
function Test-NoTerminal { return ($Yes -or [Console]::IsInputRedirected) }

# ---- vector databases ----
$ParsedStores = @()
function Read-Stores([string]$List) { # list -> $script:ParsedStores (canonical order); $false when it is not valid
  Split-List $List
  $picked = @()
  foreach ($item in $script:Items) {
    $name = $item
    if ($item -match '^[1-6]$') { $name = $StoresAll[[int]$item - 1] }
    if ($StoresAll -cnotcontains $name) {
      [Console]::Error.WriteLine('Unknown vector database: ' + $item)
      return $false
    }
    $picked += $name
  }
  $script:ParsedStores = @($StoresAll | Where-Object { $picked -ccontains $_ })
  if ($script:ParsedStores.Count -eq 0) {
    [Console]::Error.WriteLine('Choose at least one vector database.')
    return $false
  }
  return $true
}

$installed = @()
if ((Get-EnvValue 'RAG_VECTOR_STORES') -ne '') {
  if (-not (Read-Stores (Get-EnvValue 'RAG_VECTOR_STORES'))) { Die 'RAG_VECTOR_STORES in .env is not valid.' }
  $installed = @($ParsedStores)
} elseif ((Test-Path -LiteralPath (Join-Path $ScriptDir 'data/registry.sqlite') -PathType Leaf) -or (Test-Path -LiteralPath (Join-Path $ScriptDir 'chroma_data') -PathType Container)) {
  $installed = @('chroma') # an installation from before the installer: Chroma only
}

if ($optStores -ne '') {
  if (-not (Read-Stores $optStores)) { Die 'check -Stores.' }
} else {
  Say 'Vector databases (one or more, e.g. 1,3):'
  Say '  1) Chroma   2) Qdrant   3) pgvector (PostgreSQL)   4) Weaviate   5) Milvus   6) LanceDB (no container)'
  $storeDefault = 'chroma'
  if ($installed.Count -gt 0) {
    $storeDefault = ($installed -join ',')
    Say ('  Chosen earlier (saved in .env, kept): ' + $storeDefault + '. To start over, delete .env and run this again.')
  }
  while ($true) {
    if (Read-Stores (Read-Answer '> ' $storeDefault)) { break }
    if (Test-NoTerminal) { Die 'check the vector databases.' }
  }
}
$chosen = @($ParsedStores)
$kept = @($installed | Where-Object { $chosen -cnotcontains $_ })
if ($kept.Count -gt 0) {
  Say ('Keeping ' + ($kept -join ' ') + ': install.ps1 does not remove a database that is installed.')
  $null = Read-Stores (($chosen + $kept) -join ',')
  $chosen = @($ParsedStores)
}

# ---- embedding models ----
function Get-ContextLabel([string]$Tokens) {
  if ($Tokens -notmatch '^[0-9]+$') { return $Tokens }
  $count = [long]$Tokens
  if ($count -ge 1024) { return ([string][long][math]::Floor($count / 1024)) + 'K' }
  return [string]$count
}
$ParsedModels = @()
function Read-Models([string]$List, $Catalog, [string]$Kind) { # list -> $script:ParsedModels (catalog indexes)
  Split-List $List
  $found = @()
  foreach ($item in $script:Items) {
    if ($item -eq 'none' -or $item -eq '0') { continue }
    $index = -1
    for ($i = 0; $i -lt $Catalog.Count; $i++) {
      if ($item -ceq [string]($i + 1) -or $item -ceq (Get-Field $Catalog[$i] 'id') -or $item -ceq (Get-Field $Catalog[$i] 'model')) {
        $index = $i
        break
      }
    }
    if ($index -lt 0) {
      [Console]::Error.WriteLine('Unknown ' + $Kind + ': ' + $item)
      return $false
    }
    if ($found -notcontains $index) { $found += $index }
  }
  $script:ParsedModels = @($found)
  return $true
}

# A run after the first one (the installer wrote RAG_VECTOR_STORES) adds what is asked for and nothing else: the
# answer without a choice is none. The first run offers the built-in model.
$modelDefault = '1'
if ((Get-EnvValue 'RAG_VECTOR_STORES') -ne '') { $modelDefault = 'none' }
if ($optModels -ne '') {
  if (-not (Read-Models $optModels $EmbeddingModels 'model')) { Die 'check -Models.' }
} else {
  Say ''
  Say 'Embedding models (one or more, e.g. 1,2; none = no download):'
  for ($i = 0; $i -lt $EmbeddingModels.Count; $i++) {
    $m = $EmbeddingModels[$i]
    $where = 'Ollama'
    if ((Get-Field $m 'provider') -eq 'builtin') { $where = 'built-in' }
    Say ('  {0,2}) {1,-26} {2,-9} {3,5} MB  {4,4}  {5}' -f ($i + 1), (Get-Field $m 'label'), $where, (Get-Field $m 'downloadMb'),
      (Get-ContextLabel (Get-Field $m 'contextTokens')), (Get-Field $m 'note'))
  }
  if ($modelDefault -eq 'none') {
    Say '  Installed earlier: the models downloaded then stay. Enter = none (nothing more is downloaded).'
  }
  while ($true) {
    if (Read-Models (Read-Answer '> ' $modelDefault) $EmbeddingModels 'model') { break }
    if (Test-NoTerminal) { Die 'check the models.' }
  }
}
$ollamaModels = @()
$builtinModels = @()
$modelLabels = @()
foreach ($i in $ParsedModels) {
  $m = $EmbeddingModels[$i]
  $modelLabels += (Get-Field $m 'label')
  if ((Get-Field $m 'provider') -ceq 'ollama') { $ollamaModels += (Get-Field $m 'model') }
  if ((Get-Field $m 'provider') -ceq 'builtin') { $builtinModels += (Get-Field $m 'model') }
}

# ---- chat models (optional: without one RAGStation searches, and writes no answers) ----
$ParsedModels = @()
if ($optChat -ne '') {
  Split-List $optChat
  if ($ChatCatalog.Count -eq 0 -and ($Items -join ' ') -ne 'none') { Die ($ChatCatalogPath + ' is missing next to install.ps1.') }
  if (-not (Read-Models $optChat $ChatCatalog 'chat model')) { Die 'check -ChatModels.' }
} elseif ($ChatCatalog.Count -gt 0) {
  Say ''
  Say 'Chat model for written answers (Enter = none: search only). Runs in Ollama; one downloaded earlier stays:'
  for ($i = 0; $i -lt $ChatCatalog.Count; $i++) {
    $m = $ChatCatalog[$i]
    Say ('  {0,2}) {1,-26} {2,5} MB  {3}' -f ($i + 1), (Get-Field $m 'label'), (Get-Field $m 'downloadMb'), (Get-Field $m 'note'))
  }
  while ($true) {
    if (Read-Models (Read-Answer '> ' 'none') $ChatCatalog 'chat model') { break }
    if (Test-NoTerminal) { Die 'check the chat models.' }
  }
}
$chatLabels = @()
# Everything Ollama has to download: the embedding models and the chat models that were chosen.
$ollamaPulls = @($ollamaModels)
foreach ($i in $ParsedModels) {
  $m = $ChatCatalog[$i]
  $chatLabels += (Get-Field $m 'label')
  if ($ollamaPulls -cnotcontains (Get-Field $m 'model')) { $ollamaPulls += (Get-Field $m 'model') }
}

# ---- Ollama: in Docker or on this computer ----
function Test-HostOllama { return (Test-Native $Curl @('-fsS', '-m', '2', '-o', $NullFile, 'http://localhost:11434/api/version')) }
$currentOllamaUrl = Get-EnvValue 'RAG_OLLAMA_URL'
$ollamaWhere = $optOllama
if ($ollamaWhere -eq '' -and $ollamaPulls.Count -gt 0) {
  if ($currentOllamaUrl -ne '') {
    $ollamaWhere = 'host'
    if ($currentOllamaUrl.Contains('//ollama:')) { $ollamaWhere = 'docker' }
  } elseif ((-not $DryRun) -and (Test-HostOllama)) {
    Say ''
    Say 'Ollama: 1) run in Docker (CPU)   2) use Ollama on this computer (found: http://localhost:11434)'
    while ($true) {
      $reply = Read-Answer '> ' '2'
      if ($reply -ceq '1' -or $reply -ceq 'docker') { $ollamaWhere = 'docker'; break }
      if ($reply -ceq '2' -or $reply -ceq 'host') { $ollamaWhere = 'host'; break }
      if (Test-NoTerminal) { Die 'answer 1 or 2.' }
    }
  } else {
    $ollamaWhere = 'docker'
  }
}

# ---- write the choices ----
$profileList = @()
Split-List (Get-EnvValue 'COMPOSE_PROFILES')
foreach ($p in $Items) {
  if ($ManagedProfiles -cnotcontains $p) { $profileList += $p } # the user's own profiles stay
  if ($p -ceq 'ollama' -and $ollamaWhere -eq '') { $ollamaWhere = 'docker' } # set up before, nothing asked now
}
foreach ($name in $chosen) {
  if ($ContainerStores -ccontains $name) { $profileList += $name }
}
if ($ollamaWhere -eq 'docker') { $profileList += 'ollama' }

Set-EnvValue 'RAG_VECTOR_STORES' ($chosen -join ',')
Set-EnvValue 'COMPOSE_PROFILES' ($profileList -join ',')
if (($chosen -ccontains 'pgvector') -and (Get-EnvValue 'PGVECTOR_PASSWORD') -eq '') {
  $randomBytes = New-Object byte[] 16
  $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $generator.GetBytes($randomBytes)
  Set-EnvValue 'PGVECTOR_PASSWORD' (-join ($randomBytes | ForEach-Object { $_.ToString('x2') }))
}
if ($ollamaWhere -eq 'docker') { Set-EnvValue 'RAG_OLLAMA_URL' $OllamaDockerUrl }
if ($ollamaWhere -eq 'host') { Set-EnvValue 'RAG_OLLAMA_URL' $OllamaHostUrl }

# The compose files of .env are separated by ":" (COMPOSE_PATH_SEPARATOR says so, also on Windows), as install.sh
# writes them: the same .env works on every system.
function Add-ComposeFile([string]$File) { # FILE joins the compose files of .env (and an override file keeps being read)
  $files = Get-EnvValue 'COMPOSE_FILE'
  if ($files -eq '') { $files = 'docker-compose.yml' }
  if (Test-Path -LiteralPath (Join-Path $ScriptDir 'docker-compose.override.yml') -PathType Leaf) { # also one made after COMPOSE_FILE was written
    if (-not (':' + $files + ':').Contains(':docker-compose.override.yml:')) { $files = $files + ':docker-compose.override.yml' }
  }
  if (-not (':' + $files + ':').Contains(':' + $File + ':')) { $files = $files + ':' + $File }
  Set-EnvValue 'COMPOSE_FILE' $files
  Set-EnvValue 'COMPOSE_PATH_SEPARATOR' ':'
}
function Remove-ComposeFile([string]$File) { # FILE leaves the compose files of .env
  $drop = ':' + $File + ':'
  $files = ':' + (Get-EnvValue 'COMPOSE_FILE') + ':'
  $at = $files.IndexOf($drop)
  if ($at -lt 0) { return }
  $files = $files.Substring(0, $at) + ':' + $files.Substring($at + $drop.Length)
  if ($files.StartsWith(':')) { $files = $files.Substring(1) }
  if ($files.EndsWith(':')) { $files = $files.Substring(0, $files.Length - 1) }
  if ($files -ceq 'docker-compose.yml') { # what Docker reads without the two lines
    Remove-EnvValue 'COMPOSE_FILE'
    Remove-EnvValue 'COMPOSE_PATH_SEPARATOR'
  } else {
    Set-EnvValue 'COMPOSE_FILE' $files
  }
}

# Chroma that was not chosen does not exist for Docker: docker-compose.no-chroma.yml puts it in a profile that nothing
# turns on, so neither `docker compose pull` nor `up` touches it. (CHROMA_REPLICAS, the switch of an earlier
# installer, only stopped the container; its line leaves .env.)
Remove-EnvValue 'CHROMA_REPLICAS'
if ($chosen -ccontains 'chroma') {
  Remove-ComposeFile $NoChromaFile
} else {
  if (-not (Test-Path -LiteralPath (Join-Path $ScriptDir $NoChromaFile) -PathType Leaf)) {
    Write-ComposeFile $NoChromaFile @('# Chroma was not chosen: this file takes it away from Docker (no image, no container).',
      '# install.ps1 adds it to COMPOSE_FILE in .env.', 'services:', '  chroma:', '    profiles: ["chroma-off"]')
  }
  Add-ComposeFile $NoChromaFile
}

if ($CaBundle -ne '') {
  $caPath = $CaBundle
  if (-not [System.IO.Path]::IsPathRooted($caPath)) { $caPath = Join-Path $OrigPwd $caPath }
  $caFound = Test-Path -LiteralPath $caPath -PathType Leaf
  if ($caFound) { $caFound = ((Get-Item -LiteralPath $caPath).Length -gt 0) }
  if (-not $caFound) { Die ('CA bundle not found or empty: ' + $caPath) }
  if ($IsWin) { $caPath = $caPath.Replace('\', '/') } # C:/folder/ca.pem: Docker reads it, and .env needs no escaping
  Set-EnvValue 'EXTRA_CA_CERTS' $caPath
  Add-ComposeFile $CaComposeFile
} elseif ((Get-EnvValue 'EXTRA_CA_CERTS') -ne '') {
  Add-ComposeFile $CaComposeFile
}

# -Build: the backend runs the image built here from now on (also after a run without -Build).
function Test-OfficialImage([string]$Image) {
  return ($Image -eq '' -or $Image -ceq $OfficialImage -or $Image.StartsWith($OfficialImage + ':') -or $Image.StartsWith($OfficialImage + '@'))
}
if ($Build) {
  if (-not (Test-Path -LiteralPath (Join-Path $ScriptDir 'Dockerfile') -PathType Leaf)) {
    Die '-Build needs a clone of the repository (there is no Dockerfile here).'
  }
  # The name .env has already is built again; the official name is never given to a build of this folder.
  if (Test-OfficialImage (Get-EnvValue 'RAGSTATION_IMAGE')) { Set-EnvValue 'RAGSTATION_IMAGE' $LocalImage }
}
$backendImage = Get-EnvValue 'RAGSTATION_IMAGE'
# An image of this computer (built here): not the official one, and it is among the images of this computer.
function Test-ImageHere { return (Test-Native 'docker' @('image', 'inspect', $backendImage)) }
function Test-ImageIsLocal {
  if (Test-OfficialImage $backendImage) { return $false }
  if ($backendImage -ceq $LocalImage) { return $true }
  if ($DryRun) { return $false }
  return (Test-ImageHere)
}

if (-not $DryRun) {
  foreach ($folder in @('data', 'models')) { $null = New-Item -ItemType Directory -Force -Path (Join-Path $ScriptDir $folder) }
}
Save-Env

# ---- images ----
Say ''
# Only the images of what will run are downloaded: the profiles in .env name the chosen databases (and Ollama), and
# Chroma that was not chosen is not a service any more.
Say ('Vector databases: ' + ($chosen -join ', ') + '. Downloading the images ...')
$pullWarning = 'some images could not be downloaded; docker compose up tries again.'
if ($Build) {
  Say ('Building the backend image ' + $backendImage + ' from this folder ...')
  Invoke-Step 'docker' @('build', '--tag', $backendImage, '.')
  if (-not $StepOk) { Die 'the image build failed (see above). Fix it and run: install.ps1 -Build' }
  if ((-not $DryRun) -and -not (Test-ImageHere)) {
    Die ('the build finished, but ' + $backendImage + ' is not among this computer''s images (a buildx builder that keeps its results?). Try: $env:BUILDX_BUILDER = ''default'' and then install.ps1 -Build')
  }
  Invoke-Step 'docker' @('compose', 'pull', '--ignore-buildable')
  if (-not $StepOk) { Warn $pullWarning }
} elseif (Test-ImageIsLocal) {
  # Built here before: there is nothing to pull for the backend.
  if ((-not $DryRun) -and -not (Test-ImageHere)) {
    Die ('RAGSTATION_IMAGE=' + $backendImage + ' in .env, but that image is not on this computer. Build it with: install.ps1 -Build (or remove the line from .env to use the official image).')
  }
  Say ('The backend keeps the image built from this folder (' + $backendImage + '); install.ps1 -Build builds it again.')
  Invoke-Step 'docker' @('compose', 'pull', '--ignore-buildable')
  if (-not $StepOk) { Warn $pullWarning }
} else {
  Invoke-Step 'docker' @('compose', 'pull')
  if (-not $StepOk) { Warn $pullWarning }
}

# ---- TLS inspection: does Node in a container trust what it gets from the internet? ----
# Such a proxy may re-sign only some connections, so one good answer proves nothing: every address is asked several
# times, each time on a new connection and following redirects (to the CDN of the model files), and one certificate
# that Node does not trust is enough. The requests are HEAD requests: nothing is downloaded. Prints "ok",
# "tls CODE HOST" (inspection) or "net CODE" (nothing answered). The same program as in install.sh, without a double
# quote: Windows PowerShell does not pass one inside an argument to a program.
$TlsCheckJs = @'
const https = require('https');
const urls = process.argv.slice(1);
const untrusted = /CERT|SELF_SIGNED|UNABLE_TO|SIGNATURE|ISSUER|ALTNAME|INVALID_CA/;
const ask = (url, hops) => new Promise((done) => {
  const fail = (error) => done({ code: String((error && (error.code || error.message)) || 'error'), host: new URL(url).host });
  try {
    const request = https.request(url, { method: 'HEAD', agent: false, timeout: 10000 }, (response) => {
      response.resume();
      const to = response.headers.location;
      if (to && response.statusCode >= 300 && response.statusCode < 400 && hops > 0) done(ask(new URL(to, url).href, hops - 1));
      else done({ code: 'ok' });
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', fail);
    request.end();
  } catch (error) {
    fail(error);
  }
});
(async () => {
  let answered = 0;
  let last = 'error';
  for (let round = 0; round < 5; round += 1) {
    for (const url of urls) {
      const result = await ask(url, 5);
      if (result.code === 'ok') answered += 1;
      else if (untrusted.test(result.code)) return console.log('tls ' + result.code + ' ' + result.host);
      else last = result.code;
    }
    if (answered === 0) break;
  }
  console.log(answered > 0 ? 'ok' : 'net ' + last.split(' ').join('_'));
})();
'@
function Get-TlsCheck { # -> "ok", "tls CODE HOST", "net CODE" or "" (no answer)
  $js = (@($TlsCheckJs -split "`r?`n" | ForEach-Object { $_.Trim() }) -join ' ')
  $urls = @($TlsCheckUrls)
  if ($ollamaPulls.Count -gt 0) { $urls += $TlsCheckOllamaUrl }
  Get-Native 'docker' (@('compose', 'run', '--rm', '--no-deps', '-T', '--entrypoint', 'node', 'backend', '-e', $js) + $urls)
  if ($script:Captured.Count -eq 0) { return '' }
  return $script:Captured[$script:Captured.Count - 1].Trim()
}
# This computer's CA certificates: the root and intermediate stores of Windows (the computer's and the user's), as one
# PEM file next to docker-compose.yml. -> $true when ca-bundle.pem was written
function Export-CaBundle {
  $seen = @{}
  $pem = New-Object 'System.Collections.Generic.List[string]'
  foreach ($location in @('LocalMachine', 'CurrentUser')) {
    foreach ($name in @('Root', 'CA')) {
      $store = $null
      try {
        $store = New-Object System.Security.Cryptography.X509Certificates.X509Store -ArgumentList $name, ([System.Security.Cryptography.X509Certificates.StoreLocation]$location)
        $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
        foreach ($certificate in $store.Certificates) {
          if ($seen.ContainsKey($certificate.Thumbprint)) { continue }
          $seen[$certificate.Thumbprint] = $true
          $base64 = [System.Convert]::ToBase64String($certificate.RawData)
          $pem.Add('-----BEGIN CERTIFICATE-----')
          for ($at = 0; $at -lt $base64.Length; $at += 64) {
            $pem.Add($base64.Substring($at, [System.Math]::Min(64, $base64.Length - $at)))
          }
          $pem.Add('-----END CERTIFICATE-----')
        }
      } catch {
        # a store that cannot be read is left out
      } finally {
        if ($null -ne $store) { $store.Close() }
      }
    }
  }
  if ($pem.Count -eq 0) { return $false }
  Write-Lines $CaBundleFile $pem.ToArray()
  return $true
}
if ((-not $NoCa) -and (Get-EnvValue 'EXTRA_CA_CERTS') -eq '') {
  if ($DryRun) {
    Say '+ (check from a container, several times per address, whether a TLS-inspecting proxy re-signs HTTPS)'
  } else {
    Say 'Checking whether this network inspects TLS ...'
    $result = Get-TlsCheck
    $noAnswer = $result
    if ($noAnswer -eq '') { $noAnswer = 'no answer' }
    if ($result -ceq 'ok') {
      # nothing to do
    } elseif ($result.StartsWith('tls ')) {
      $tlsParts = @($result -split ' ')
      $tlsCode = $tlsParts[1]
      $tlsHost = $tlsParts[$tlsParts.Count - 1]
      $bundle = './' + $CaBundleFile
      if (Export-CaBundle) {
        Say ''
        Say ('TLS inspection found: a container does not trust the certificate of ' + $tlsHost + ' (' + $tlsCode + ').')
        $reply = Read-Answer ('Give the containers this computer''s CA bundle (' + $bundle + ')? [Y/n] ') 'Y'
        if ($reply -match '^[Nn]') {
          Warn 'model downloads from the containers will fail; install.ps1 -CaBundle FILE adds it later.'
        } else {
          Set-EnvValue 'EXTRA_CA_CERTS' $bundle
          Add-ComposeFile $CaComposeFile
          Save-Env
          $result = Get-TlsCheck
          if ($result -ceq 'ok') {
            Say ('Containers trust it now (' + $CaComposeFile + ' is on).')
          } else {
            $noAnswer = $result
            if ($noAnswer -eq '') { $noAnswer = 'no answer' }
            Warn ('still failing with the CA bundle (' + $noAnswer + '); is the company CA in ' + $bundle + '? Give the right file with: install.ps1 -CaBundle FILE')
          }
        }
      } else {
        Warn ('TLS inspection found (' + $tlsHost + ': ' + $tlsCode + '), but no CA bundle was found on this computer. Export the company CA to a file and run: install.ps1 -CaBundle FILE')
      }
    } else {
      Warn ('a container could not reach huggingface.co (' + $noAnswer + '); model downloads may fail. Check the internet connection and run install.ps1 again.')
    }
  }
}

# ---- start ----
Invoke-Step 'docker' @('compose', 'up', '-d')
if (-not $StepOk) {
  Die 'docker compose up failed (see above). A port that is in use: set BACKEND_HOST_PORT / CHROMA_HOST_PORT in .env. Then run install.ps1 again.'
}
$port = Get-EnvValue 'BACKEND_HOST_PORT'
if ($port -eq '') { $port = '3010' }
function Wait-Backend { # three minutes at most, also when a connection hangs instead of being refused
  $deadline = [DateTime]::UtcNow.AddSeconds(180)
  for ($attempt = 0; $attempt -lt 90 -and [DateTime]::UtcNow -lt $deadline; $attempt++) {
    if (Test-Native $Curl @('-fsS', '-m', '3', '-o', $NullFile, ('http://localhost:' + $port + '/health'))) { return $true }
    Start-Sleep -Seconds 2
  }
  return $false
}
$backendUp = $true
if ($DryRun) {
  Say ('+ (wait for http://localhost:' + $port + '/health)')
} elseif (-not (Wait-Backend)) {
  $backendUp = $false
  Warn ('the backend did not answer on http://localhost:' + $port + ' within 3 minutes; see docker compose logs backend.')
}

# ---- Ollama on this computer must be reachable from the containers ----
function Test-OllamaReachable {
  $js = "fetch('http://host.docker.internal:11434/api/version',{signal:AbortSignal.timeout(5000)}).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"
  return (Test-Native 'docker' @('compose', 'exec', '-T', 'backend', 'node', '-e', $js))
}
if ($ollamaWhere -eq 'host') {
  if ($DryRun) {
    Say '+ (check that Ollama on this computer answers the containers at http://host.docker.internal:11434)'
  } elseif (-not (Test-HostOllama)) {
    Warn 'Ollama is not running on this computer (http://localhost:11434). Start it and run install.ps1 again.'
  } elseif (-not (Test-OllamaReachable)) {
    [Console]::Error.WriteLine(@'

Ollama runs on this computer, but the containers cannot reach it (http://host.docker.internal:11434).
By default Ollama listens on 127.0.0.1 only. Let it listen on all addresses with OLLAMA_HOST=0.0.0.0:
  Windows (the app):  setx OLLAMA_HOST 0.0.0.0   then quit Ollama (its icon next to the clock) and start it again
  ollama serve:       $env:OLLAMA_HOST = '0.0.0.0'; ollama serve
Port 11434 is then open to your network as well; close it in the firewall if needed. Then run install.ps1 again.
'@)
  } else {
    Say 'Ollama on this computer answers the containers.'
  }
}

# ---- models ----
$failed = @()
# Only the models that were chosen are downloaded. A chosen built-in model: its files go into ./models/<model> now,
# with curl (which trusts what this computer trusts), so the setup page shows it as installed and the first indexing
# does not wait for a download. A file gets its name when it is complete; one that is there already is kept. A
# built-in model that was not chosen is not fetched here: the backend downloads it when a collection first uses it.
function Get-BuiltinModel([string]$Model, [string]$Progress) { # -> $true when every file is there
  foreach ($file in $BuiltinModelFiles) {
    $target = 'models/' + $Model + '/' + $file
    $url = $ModelFilesUrl + '/' + $Model + '/resolve/main/' + $file
    if ($DryRun) {
      Say ('+ ' + $Curl + ' -fL -o ' + $target + ' ' + $url)
      continue
    }
    $full = Join-Path $ScriptDir $target
    if ((Test-Path -LiteralPath $full -PathType Leaf) -and (Get-Item -LiteralPath $full).Length -gt 0) { continue }
    $folder = Split-Path -Parent $full
    try {
      $null = New-Item -ItemType Directory -Force -Path $folder
    } catch {
      Warn ('cannot write to ./' + (Split-Path -Parent $target).Replace('\', '/') + '; without it the model is downloaded on its first use.')
      return $false
    }
    Say ('  ' + $file)
    & $Curl '-fL' '--retry' '3' $Progress '-o' ($target + '.part') $url | Out-Host
    if ($LASTEXITCODE -ne 0) {
      Remove-Item -LiteralPath ($full + '.part') -Force -ErrorAction SilentlyContinue
      Warn ('could not download ' + $file + ' from ' + $ModelFilesUrl + ' (see above); without it the model is downloaded on its first use.')
      return $false
    }
    Move-Item -LiteralPath ($full + '.part') -Destination $full -Force
  }
  return $true
}
if ($builtinModels.Count -gt 0) {
  $curlProgress = '-#'
  if ([Console]::IsOutputRedirected) { $curlProgress = '-sS' }
  foreach ($model in $builtinModels) {
    Say ''
    Say ('Downloading the built-in model ' + $model + ' into ./models (once) ...')
    if (-not (Get-BuiltinModel $model $curlProgress)) { $failed += $model }
  }
}
if ($ollamaPulls.Count -gt 0) {
  Say ''
  Say ('Downloading the Ollama models: ' + ($ollamaPulls -join ' '))
  if ($ollamaWhere -eq 'docker') {
    $execArguments = @('compose', 'exec')
    if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected) { $execArguments += '-T' }
    if (-not $DryRun) {
      $attempt = 0
      while (-not (Test-Native 'docker' @('compose', 'exec', '-T', 'ollama', 'ollama', 'list'))) {
        $attempt++
        if ($attempt -ge 30) {
          Warn 'Ollama did not start; see docker compose logs ollama.'
          break
        }
        Start-Sleep -Seconds 2
      }
    }
    foreach ($model in $ollamaPulls) {
      Invoke-Step 'docker' ($execArguments + @('ollama', 'ollama', 'pull', $model))
      if (-not $StepOk) { $failed += $model }
    }
  } elseif ($DryRun -or (Test-HostOllama)) {
    $hasOllama = Test-Program 'ollama'
    foreach ($model in $ollamaPulls) {
      if ($hasOllama) {
        Invoke-Step 'ollama' @('pull', $model)
      } elseif ($DryRun) {
        Say ('+ ' + $Curl + ' -fsS -X POST http://localhost:11434/api/pull -d {"model":"' + $model + '","stream":false}')
        $StepOk = $true
      } else {
        # The request body goes in through the input: the two PowerShells pass a double quote in an argument differently.
        ('{"model":"' + $model + '","stream":false}') | & $Curl '-fsS' '-X' 'POST' 'http://localhost:11434/api/pull' '-d' '@-'
        $StepOk = ($LASTEXITCODE -eq 0)
      }
      if (-not $StepOk) { $failed += $model }
    }
  } else {
    $failed += $ollamaPulls
  }
}
if ($failed.Count -gt 0) { Warn ('not downloaded: ' + ($failed -join ' ') + ' (run install.ps1 again to retry).') }

# ---- done ----
if ($DryRun) {
  Say ''
  Say '--- .env (dry run: not written) ---'
  foreach ($envLine in $EnvLines) { Say $envLine }
  Say '--- end of .env ---'
  Leave 0
}
if (-not $backendUp) {
  Die ('the containers were started, but the backend does not answer on http://localhost:' + $port + '. See docker compose ps and docker compose logs backend, then run install.ps1 again.')
}
Say ''
Say ('RAGStation is running. Vector databases: ' + ($chosen -join ', ') + '.')
if ($modelLabels.Count -gt 0) { Say ('Embedding models: ' + ($modelLabels -join ', ') + '.') }
if ($chatLabels.Count -gt 0) { Say ('Chat models: ' + ($chatLabels -join ', ') + ' (in Ollama; the setup page after the first sign-in turns written answers on).') }
Get-Native $Curl @('-fsS', '-m', '5', ('http://localhost:' + $port + '/v1/admin/setup'))
if ($CapturedOk -and ($Captured -join "`n").Contains('"required":true')) {
  Get-Native 'docker' @('compose', 'logs', '--no-color', 'backend')
  $code = '(docker compose logs backend shows it)'
  $codes = [regex]::Matches(($Captured -join "`n"), '[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){4}')
  if ($codes.Count -gt 0) { $code = $codes[$codes.Count - 1].Value }
  Say ('Open http://localhost:' + $port + '/admin and create the first admin with this setup code: ' + $code)
} else {
  Say ('Open http://localhost:' + $port + '/admin and sign in.')
}
Leave 0
