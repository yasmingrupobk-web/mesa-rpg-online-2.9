[CmdletBinding()]
param(
    [ValidateRange(1, 65535)]
    [int]$Port = 3000
)

$ErrorActionPreference = 'Stop'
$origin = "http://127.0.0.1:$Port"
$healthUrl = "$origin/health"

$cloudflared = Get-Command cloudflared.exe -ErrorAction SilentlyContinue
if (-not $cloudflared) {
    throw 'cloudflared nao foi encontrado. Instale a versao oficial para Windows e abra uma nova janela antes de tentar novamente: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/'
}

try {
    $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 5
    if (-not $health.ok) { throw 'Resposta de saude invalida.' }
} catch {
    throw "O servidor do jogo nao respondeu em $origin. Inicie primeiro o atalho do servidor local e mantenha a janela aberta."
}

Write-Host ''
Write-Host 'Criando um endereco HTTPS temporario para o teste...'
Write-Host 'Compartilhe somente o endereco https://*.trycloudflare.com exibido abaixo.'
Write-Host 'Mantenha esta janela aberta. Use Ctrl+C para fechar o acesso externo.'
Write-Host ''

& $cloudflared.Source tunnel --no-autoupdate --url $origin
if ($LASTEXITCODE -ne 0) { throw "O Cloudflare Tunnel encerrou com codigo $LASTEXITCODE." }
