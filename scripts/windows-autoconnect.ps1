<#
.SYNOPSIS
  ScribeMem Windows One-Button Auto-Connect Helper
  Safely configures Claude Desktop, Claude Code, Cursor, and Codex on Windows
  with automated timestamped backups and instant 1-click Undo.

.EXAMPLE
  .\windows-autoconnect.ps1 -McpUrl "https://scribemem.helmian.cloud/t/demo/mcp" -Token "smm_live_..."
  .\windows-autoconnect.ps1 -Undo
#>

[CmdletBinding()]
param(
    [string]$McpUrl,
    [string]$Token,
    [switch]$Undo,
    [switch]$Force
)

$ErrorActionPreference = "Stop"

$HistoryFile = Join-Path $env:USERPROFILE ".scribemem-autoconnect-history.json"

function Write-Step {
    param([string]$Text)
    Write-Host "[ScribeMem] " -ForegroundColor Cyan -NoNewline
    Write-Host $Text -ForegroundColor White
}

function Write-Success {
    param([string]$Text)
    Write-Host "[SUCCESS] " -ForegroundColor Green -NoNewline
    Write-Host $Text -ForegroundColor White
}

function Write-Warn {
    param([string]$Text)
    Write-Host "[WARNING] " -ForegroundColor Yellow -NoNewline
    Write-Host $Text -ForegroundColor White
}

# --- UNDO MODE ---
if ($Undo) {
    Write-Step "Executing Undo — Restoring previous configurations..."
    if (-not (Test-Path $HistoryFile)) {
        Write-Warn "No previous backup history found at $HistoryFile."
        exit 1
    }

    $History = Get-Content $HistoryFile -Raw | ConvertFrom-Json
    $RestoredCount = 0

    foreach ($entry in $History.backups) {
        if (Test-Path $entry.backupPath) {
            Copy-Item -Path $entry.backupPath -Destination $entry.targetPath -Force
            Write-Success "Restored $($entry.client): $($entry.targetPath)"
            $RestoredCount++
        } else {
            Write-Warn "Backup file missing for $($entry.client): $($entry.backupPath)"
        }
    }

    Remove-Item $HistoryFile -Force -ErrorAction SilentlyContinue
    Write-Success "Undo complete. Restored $RestoredCount configuration(s)."
    exit 0
}

# --- INSTALL / CONNECT MODE ---
if (-not $McpUrl) {
    Write-Host "======================================================" -ForegroundColor Cyan
    Write-Host "   ScribeMem Windows One-Button Auto-Connect Helper   " -ForegroundColor Cyan
    Write-Host "======================================================" -ForegroundColor Cyan
    Write-Host ""
    $McpUrl = Read-Host "Enter your ScribeMem MCP URL (e.g. https://scribemem.helmian.cloud/t/<id>/mcp)"
}

if (-not $Token) {
    $Token = Read-Host "Enter your ScribeMem Access Token (optional if using cookie/direct auth)"
}

if (-not $McpUrl) {
    Write-Error "MCP URL is required."
    exit 1
}

$Timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$Backups = @()

# Client Definitions for Windows
$Clients = @(
    @{
        Name = "Claude Desktop"
        Path = Join-Path $env:APPDATA "Claude\claude_desktop_config.json"
        Format = "mcpServers"
    },
    @{
        Name = "Claude Code"
        Path = Join-Path $env:USERPROFILE ".claude\mcp.json"
        Format = "mcpServers"
    },
    @{
        Name = "Cursor"
        Path = Join-Path $env:USERPROFILE ".cursor\mcp.json"
        Format = "mcpServers"
    },
    @{
        Name = "Codex"
        Path = Join-Path $env:USERPROFILE ".codex\config.json"
        Format = "mcpServers"
    }
)

Write-Step "Detecting installed AI developer clients on Windows..."

$InstalledCount = 0

foreach ($client in $Clients) {
    $targetDir = Split-Path $client.Path -Parent
    $targetFile = $client.Path

    # Check if parent dir or config exists
    if ((Test-Path $targetDir) -or (Test-Path $targetFile)) {
        $InstalledCount++
        Write-Step "Configuring $($client.Name)..."

        $configData = @{}
        $originalExists = Test-Path $targetFile

        if ($originalExists) {
            # Create timestamped backup
            $backupPath = "$targetFile.$Timestamp.bak"
            Copy-Item -Path $targetFile -Destination $backupPath -Force
            Write-Host "  Backed up to: $backupPath" -ForegroundColor DarkGray

            $Backups += @{
                client = $client.Name
                targetPath = $targetFile
                backupPath = $backupPath
                timestamp = $Timestamp
            }

            try {
                $rawJson = Get-Content $targetFile -Raw -ErrorAction SilentlyContinue
                if ($rawJson) {
                    $configData = $rawJson | ConvertFrom-Json -AsHashtable
                }
            } catch {
                Write-Warn "  Existing JSON had syntax errors; resetting to clean structure."
                $configData = @{}
            }
        } else {
            if (-not (Test-Path $targetDir)) {
                New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
            }
        }

        if (-not $configData.ContainsKey("mcpServers")) {
            $configData["mcpServers"] = @{}
        }

        # Build ScribeMem server entry
        $serverEntry = [ordered]@{
            "url" = $McpUrl
        }

        if ($Token) {
            $serverEntry["headers"] = @{
                "Authorization" = "Bearer $Token"
            }
        }

        $configData["mcpServers"]["scribemem"] = $serverEntry

        # Write formatted JSON back safely
        $newJson = $configData | ConvertTo-Json -Depth 10
        Set-Content -Path $targetFile -Value $newJson -Encoding UTF8
        Write-Success "  Configured $($client.Name) successfully."
    }
}

if ($InstalledCount -eq 0) {
    Write-Warn "No standard client directories found. Creating default Cursor config at $($Clients[2].Path)..."
    $targetDir = Split-Path $Clients[2].Path -Parent
    New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
    $configData = @{
        "mcpServers" = @{
            "scribemem" = @{
                "url" = $McpUrl
            }
        }
    }
    if ($Token) {
        $configData["mcpServers"]["scribemem"]["headers"] = @{ "Authorization" = "Bearer $Token" }
    }
    $newJson = $configData | ConvertTo-Json -Depth 10
    Set-Content -Path $Clients[2].Path -Value $newJson -Encoding UTF8
    Write-Success "Created default Cursor config."
}

# Record history for instant Undo
if ($Backups.Count -gt 0) {
    $HistoryRecord = @{
        timestamp = $Timestamp
        backups = $Backups
    }
    $HistoryRecord | ConvertTo-Json -Depth 5 | Set-Content -Path $HistoryFile -Encoding UTF8
    Write-Step "Backup history saved. You can revert anytime by running: .\windows-autoconnect.ps1 -Undo"
}

Write-Host ""
Write-Success "ScribeMem is now connected to your AI tools!"
Write-Host "Restart your AI tool (Cursor, Claude, or Codex) to begin using persistent ScribeMem memory." -ForegroundColor Green
