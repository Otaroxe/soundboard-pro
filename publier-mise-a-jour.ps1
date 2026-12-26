<#
.SYNOPSIS
  Compile l'installeur NSIS Soundboard Pro et publie automatiquement une nouvelle GitHub Release
  (avec latest.yml, .blockmap et SHA256SUMS.txt) pour déclencher l'auto-update chez tous les amis.

.EXAMPLE
  # 1. Augmente "version" dans package.json (ex: "2.0.0" -> "2.1.0")
  # 2. Lance ce script :
  .\publier-mise-a-jour.ps1 -Notes "Nouveaux effets vocaux et corrections de bugs"
#>
param(
  [string]$Notes = ""
)

$ErrorActionPreference = "Stop"
$Repo = "Otaroxe/soundboard-pro"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

# Résolution de gh (plugin Antigravity en priorité, sinon PATH)
$PluginGh = "C:\Users\jsp\.gemini\config\plugins\github\skills\github\scripts\gh.cmd"
if (Test-Path $PluginGh) {
  $GhBin = $PluginGh
} elseif (Get-Command gh -ErrorAction SilentlyContinue) {
  $GhBin = "gh"
} else {
  throw "GitHub CLI (gh) introuvable. Installez gh ou utilisez le plugin GitHub Antigravity."
}

$Pkg = Get-Content (Join-Path $Root "package.json") -Raw | ConvertFrom-Json
$Version = $Pkg.version
$Tag = "v$Version"
Write-Host "=== Publication Soundboard Pro $Tag vers $Repo ===" -ForegroundColor Cyan

# 1. Vérification syntaxe JS
Write-Host "[1/4] Vérification syntaxe (npm test)..." -ForegroundColor Yellow
npm test
if ($LASTEXITCODE -ne 0) { throw "npm test a échoué." }

# 2. Compilation de l'installeur NSIS
Write-Host "[2/4] Compilation de l'installeur NSIS (npm run dist:nsis)..." -ForegroundColor Yellow
npm run dist:nsis
if ($LASTEXITCODE -ne 0) { throw "npm run dist:nsis a échoué." }

$DistDir = Join-Path $Root "dist"
$ExeFile = Join-Path $DistDir "Soundboard-Pro-Setup-$Version.exe"
$BlockmapFile = Join-Path $DistDir "Soundboard-Pro-Setup-$Version.exe.blockmap"
$LatestYml = Join-Path $DistDir "latest.yml"
$ShaFile = Join-Path $DistDir "SHA256SUMS.txt"

foreach ($f in @($ExeFile, $BlockmapFile, $LatestYml)) {
  if (-not (Test-Path $f)) {
    throw "Fichier de build manquant : $f"
  }
}

# 3. Génération SHA256SUMS.txt
Write-Host "[3/4] Calcul du condensat SHA-256..." -ForegroundColor Yellow
$Hash = (Get-FileHash -Path $ExeFile -Algorithm SHA256).Hash.ToLowerInvariant()
$ExeName = Split-Path -Leaf $ExeFile
"$Hash  $ExeName" | Set-Content -Path $ShaFile -Encoding ascii

# 4. Publication de la GitHub Release
Write-Host "[4/4] Publication de la GitHub Release $Tag..." -ForegroundColor Yellow
if ([string]::IsNullOrWhiteSpace($Notes)) {
  $Notes = @"
## ⚡ Soundboard Pro Studio $Tag

Mise à jour automatique disponible directement dans l'application (ou téléchargez ``$ExeName`` ci-dessous).

- **Installation Windows 10/11** : sans droits Administrateur. Si SmartScreen s'affiche à la première installation : *Informations complémentaires → Exécuter quand même*.
- **SHA-256** : ``$Hash``
"@
}

$NotesPath = Join-Path $DistDir "release-notes-$Tag.md"
$Notes | Set-Content -Path $NotesPath -Encoding utf8

& $GhBin release create $Tag $ExeFile $BlockmapFile $LatestYml $ShaFile `
  -R $Repo `
  --title "Soundboard Pro Studio $Tag" `
  --notes-file $NotesPath

if ($LASTEXITCODE -ne 0) { throw "Échec de la création de la Release GitHub." }
Remove-Item $NotesPath -ErrorAction SilentlyContinue

Write-Host "✅ Release $Tag publiée avec succès ! Tous les utilisateurs recevront la mise à jour automatiquement." -ForegroundColor Green
