# Testar o RPG pela internet usando este computador

Este modo mantém o backend Node.js, Socket.IO e WebRTC no computador local. O Cloudflare Tunnel fornece um endereço HTTPS externo e encaminha também as conexões WebSocket. Não é necessário abrir portas no roteador nem publicar o backend no Cloudflare Pages.

## Preparação no Windows

1. Instale o [Node.js LTS](https://nodejs.org/) se ainda não estiver instalado. O projeto requer Node.js 20.9 ou superior.
2. Instale o [`cloudflared` oficial para Windows](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/). Depois da instalação, feche e abra novamente o terminal ou o Explorador de Arquivos.
3. Opcional: copie `.env.local.example` para `.env.local` e preencha somente o necessário. Esse arquivo é ignorado pelo Git. Nunca coloque tokens, senhas ou credenciais em arquivos versionados.

## Teste rápido, sem login na Cloudflare

1. Dê dois cliques em `start-local-server.cmd` e mantenha a janela aberta.
2. Dê dois cliques em `start-cloudflare-tunnel.cmd` e mantenha a segunda janela aberta.
3. A segunda janela mostrará um endereço aleatório terminado em `trycloudflare.com`. Abra esse endereço no computador e no celular.
4. Ao terminar, pressione `Ctrl+C` nas duas janelas. O endereço externo deixa de funcionar quando o Tunnel é encerrado.

O endereço muda sempre que o Quick Tunnel é reiniciado. Esse modo é apenas para testes, não tem garantia de disponibilidade e não deve ser usado como hospedagem permanente. O limite atual da Cloudflare para Quick Tunnels é de 200 requisições simultâneas; isso é suficiente para testes pequenos do RPG.

## Endereço fixo com uma conta Cloudflare

Para usar um domínio ou subdomínio fixo, faça a autenticação pessoalmente no computador. As credenciais ficam na pasta de configuração do `cloudflared`, fora deste repositório.

1. No PowerShell, execute `cloudflared tunnel login` e conclua o login no navegador.
2. Crie um túnel com `cloudflared tunnel create mesa-rpg-local`.
3. Na Cloudflare, associe um hostname público ao serviço local `http://127.0.0.1:3000`. Isso pode ser feito em **Networking > Tunnels > Routes > Add route > Published application**.
4. Inicie o servidor com `start-local-server.cmd`.
5. Inicie o túnel nomeado conforme a instrução exibida no painel da Cloudflare ou com `cloudflared tunnel run mesa-rpg-local`, caso tenha criado uma configuração local.

Não copie para o Git o token do túnel, `cert.pem`, arquivos de credenciais JSON nem o conteúdo de `.env.local`. Para uma instalação permanente, prefira o túnel gerenciado pelo painel e siga o comando gerado pela própria Cloudflare no computador servidor.

## Limitações importantes

- O site só fica disponível enquanto o computador, o servidor e o Tunnel estiverem ligados.
- Desative a suspensão automática do Windows durante a sessão de teste.
- Use uma única instância do servidor. O estado de presença e a sinalização WebRTC ficam na memória desse processo.
- O Tunnel protege e encaminha o acesso ao backend, mas não substitui um servidor TURN. Em 4G/5G, CGNAT ou redes corporativas, configure `TURN_URL`, `TURN_USERNAME` e `TURN_CREDENTIAL` em `.env.local` para aumentar a chance de áudio e vídeo conectarem.
- Sem `DATABASE_URL`, os dados ficam em `.runtime/rooms.json` neste computador. Faça cópia desse arquivo antes de mudanças importantes.

## Diagnóstico rápido

- Servidor local: abra `http://127.0.0.1:3000/health` e confirme que aparece `ok`.
- Tunnel não inicia: confirme que o servidor local está aberto e que `cloudflared --version` funciona em uma nova janela do PowerShell.
- O endereço externo abre, mas câmera/microfone não: confirme as permissões do navegador e configure TURN para redes restritivas.
- O endereço externo parou: verifique se alguma das duas janelas foi fechada ou se o computador entrou em suspensão.
