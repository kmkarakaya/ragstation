<#
.SYNOPSIS
Choose the Windows parent folder containing RAGStation's document folders.
.DESCRIPTION
Run from a RAGStation v0.5.0 or newer Compose installation, or pass its directory
with -InstallDirectory. The script saves the host folder in .env and starts Compose.
In the admin panel, create a Server folder collection and choose a subfolder of
the Windows folder you shared. Compose mounts it read-only.
.EXAMPLE
powershell.exe -NoProfile -STA -ExecutionPolicy RemoteSigned -File .\scripts\setup-source-folder.ps1
#>
[CmdletBinding()]
param(
    [string]$InstallDirectory = '.',
    [string]$Folder,
    [switch]$ConfigureOnly
)

$ErrorActionPreference = 'Stop'

$installPath = (Resolve-Path -LiteralPath $InstallDirectory).ProviderPath
$composeFile = Join-Path $installPath 'docker-compose.yml'
$envFile = Join-Path $installPath '.env'
$setting = 'RAG_SOURCE_FOLDERS_HOST_DIR'
if (!(Test-Path -LiteralPath $composeFile -PathType Leaf) -or
    !(Select-String -LiteralPath $composeFile -Pattern $setting -SimpleMatch -Quiet)) {
    throw 'Use the docker-compose.yml from RAGStation v0.5.0 or newer.'
}

if (!$Folder) {
    Add-Type -AssemblyName System.Windows.Forms
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    $dialog.Description = 'Choose the parent of the document folders you want to share with RAGStation.'
    $dialog.ShowNewFolderButton = $false
    try {
        if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { return }
        $Folder = $dialog.SelectedPath
    } finally {
        $dialog.Dispose()
    }
}

$directory = Get-Item -LiteralPath $Folder
if (!$directory.PSIsContainer -or $directory.PSProvider.Name -ne 'FileSystem' -or
    $directory.FullName -notmatch '^[A-Za-z]:\\') {
    throw 'Choose a folder on a Windows drive.'
}

$hostPath = $directory.FullName.Replace('\', '/').Replace("'", "\'")
$assignment = "$setting='$hostPath'"
$envText = if (Test-Path -LiteralPath $envFile) { [IO.File]::ReadAllText($envFile) } else { '' }
$lineEnding = if ($envText.Contains("`n") -and !$envText.Contains("`r`n")) { "`n" } else { "`r`n" }
$assignmentPattern = "(?m)^[ \t]*(?:export[ \t]+)?$setting[ \t]*[=:][^\r\n]*"
if ($envText -match $assignmentPattern) {
    $envText = [regex]::Replace($envText, $assignmentPattern, { param($match) $assignment })
} else {
    if ($envText.Length -gt 0 -and !$envText.EndsWith("`n")) { $envText += $lineEnding }
    $envText += $assignment + $lineEnding
}

[IO.File]::WriteAllText($envFile, $envText)
Write-Host "Saved $setting in $envFile"

if ($ConfigureOnly) { return }

Push-Location -LiteralPath $installPath
try {
    docker compose up -d
    if ($LASTEXITCODE -ne 0) { throw "Docker Compose exited with code $LASTEXITCODE." }
} finally {
    Pop-Location
}
