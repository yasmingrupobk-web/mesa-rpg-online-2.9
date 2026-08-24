[CmdletBinding()]
param(
    [ValidateRange(1, 65535)]
    [int]$Port,
    [switch]$SkipInstall
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $projectRoot '.env.local'

function Import-LocalEnvironment {
    param([string]$Path)

    if (-not (Test-Path -LiteralPath $Path)) { return }

    foreach ($rawLine in Get-Content -LiteralPath $Path) {
        $line = $rawLine.Trim()
        if (-not $line -or $line.StartsWith('#')) { continue }
        if ($line -notmatch '^([A-Za-z_][A-Za-z0-9_]*)=(.*)$') {
            throw "Linha invalida em .env.local. Use NOME=valor e nao inclua comandos."
        }

        $name = $matches[1]
        $value = $matches[2].Trim()
        if ($value.Length -ge 2) {
            $first = $value.Substring(0, 1)
            $last = $value.Substring($value.Length - 1, 1)
            if (($first -eq '"' -and $last -eq '"') -or ($first -eq "'" -and $last -eq "'")) {
                $value = $value.Substring(1, $value.Length - 2)
            }
        }
        [Environment]::SetEnvironmentVariable($name, $value, 'Process')
    }
}

Import-LocalEnvironment -Path $envFile

if ($PSBoundParameters.ContainsKey('Port')) {
    $env:PORT = [string]$Port
} elseif (-not $env:PORT) {
    $env:PORT = '3000'
}

# O Tunnel acessa o servidor pela propria maquina. Manter loopback evita expor a
# porta diretamente na rede local; o acesso externo ocorre somente pelo cloudflared.
if (-not $env:HOST) { $env:HOST = '127.0.0.1' }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw 'Node.js 20.9 ou superior nao foi encontrado. Instale o Node.js LTS antes de continuar.'
}
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
    throw 'npm nao foi encontrado. Reinstale o Node.js LTS com o npm habilitado.'
}

Push-Location $projectRoot
try {
    if (-not $SkipInstall -and -not (Test-Path -LiteralPath (Join-Path $projectRoot 'node_modules'))) {
        Write-Host 'Preparando as dependencias do jogo...'
        & npm.cmd install
        if ($LASTEXITCODE -ne 0) { throw 'Falha ao instalar as dependencias.' }
    }

    Write-Host ''
    Write-Host "Servidor local: http://127.0.0.1:$($env:PORT)"
    Write-Host 'Mantenha esta janela aberta durante o teste. Use Ctrl+C para encerrar.'
    Write-Host ''
    & node server.js
    if ($LASTEXITCODE -ne 0) { throw "O servidor encerrou com codigo $LASTEXITCODE." }
} finally {
    Pop-Location
}
