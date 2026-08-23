# Mesa RPG Online — V22.2 Northflank

Versão preparada para **Northflank via Dockerfile**, com foco em estabilidade do chat de voz/vídeo e uso de dois aparelhos pelo mesmo jogador.

## Regra de voz e vídeo com dois aparelhos

Quando computador e celular entram com o mesmo Nome de Jogador na mesma campanha:

- continuam contando como **um único jogador**;
- o primeiro aparelho conectado fica como fonte inicial da chamada;
- o segundo aparelho entra automaticamente em **modo somente recepção** e não toma câmera/microfone sozinho;
- na aba **Sala**, o jogador escolhe qual aparelho será o ativo usando o botão **Usar**;
- somente o aparelho ativo pode publicar câmera, microfone e compartilhamento de tela;
- o aparelho secundário recebe o áudio e o vídeo do aparelho ativo e de todos os demais jogadores;
- ao trocar a fonte, o aparelho anterior encerra imediatamente câmera/microfone/tela e continua apenas recebendo;
- se o aparelho ativo desconectar, um aparelho restante do mesmo jogador assume automaticamente;
- **Música e Som ambiente não são afetados** pela escolha do aparelho de chamada: continuam sendo reproduzidos/sincronizados separadamente em cada navegador.

A restrição é aplicada em duas camadas: o cliente WebRTC não envia tracks no aparelho passivo e o servidor rejeita estado de câmera/microfone/tela vindo de um endpoint que não seja a fonte selecionada.

### Correção V22.2 — publicação de áudio/vídeo

- ao ativar ou trocar o aparelho de voz/vídeo, os tracks locais são recolocados nos `RTCRtpSender`;
- a conexão é renegociada para garantir que o aparelho ativo saia de recepção para envio real;
- os transceivers de áudio e vídeo agora têm referências fixas por conexão, evitando associação com o transceiver errado após reconexões;
- o monitor da malha WebRTC verifica periodicamente se um sender perdeu seu track e corrige automaticamente;
- a regra de fonte única por jogador permanece inalterada.

## Deploy no Northflank

1. Envie esta pasta para um repositório GitHub/GitLab/Bitbucket.
2. No Northflank, crie um **Combined Service** apontando para o repositório.
3. Use **Dockerfile** como método de build, com contexto na raiz e arquivo `/Dockerfile`.
4. Exponha uma porta pública **HTTP 3000**. O Northflank publica HTTP/HTTPS externamente e encaminha para essa porta do contêiner.
5. Configure health check HTTP em **`/health`** na porta 3000.
6. Mantenha **1 réplica** nesta versão. A presença online e o signaling Socket.IO/WebRTC ainda ficam na memória do processo; múltiplas réplicas exigiriam um adapter compartilhado (ex.: Redis) para não separar jogadores da mesma sala.
7. Configure as variáveis de ambiente necessárias.

Variáveis recomendadas:

```text
PORT=3000
HOST=0.0.0.0
PUBLIC_BASE_URL=https://SEU-DOMINIO-OU-SUBDOMINIO-NORTHFLANK
DATABASE_URL=<conexão PostgreSQL>
DATABASE_TLS_ENABLED=<true ou false, conforme o addon>
TURN_URL=turn:SEU-TURN:3478?transport=udp,turns:SEU-TURN:5349?transport=tcp
TURN_USERNAME=<usuário TURN>
TURN_CREDENTIAL=<senha TURN>
```

Para a autorização de campanhas Vampiro V6, quando usar SMTP:

```text
V6_APPROVAL_EMAIL=v.f.lune@gmail.com
SMTP_USER=<conta que enviará o e-mail>
SMTP_PASS=<senha de aplicativo / credencial SMTP>
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
```

### Persistência no Northflank

A opção recomendada é definir `DATABASE_URL` com PostgreSQL. Sem banco, o servidor usa `.runtime/rooms.json`; esse arquivo fica no filesystem do contêiner e pode desaparecer quando o serviço for recriado. Como alternativa, é possível montar um volume persistente e apontar, por exemplo:

```text
ROOMS_DATA_FILE=/var/data/mesa-rpg/rooms.json
```

Para voz/vídeo em 4G/5G, CGNAT, Wi-Fi corporativo e NAT restritivo, configure um servidor **TURN**. O Northflank hospeda o servidor HTTP/Socket.IO de signaling; a mídia WebRTC continua peer-to-peer ou passa pelo TURN quando necessário.

## Teste pelo computador com Cloudflare Tunnel

Para usar este computador como servidor temporário e permitir testes externos sem Cloudflare Pages, consulte [TESTE-CLOUDFLARE-TUNNEL.md](TESTE-CLOUDFLARE-TUNNEL.md). Há atalhos para Windows que iniciam o servidor local e um Quick Tunnel sem abrir portas no roteador.
