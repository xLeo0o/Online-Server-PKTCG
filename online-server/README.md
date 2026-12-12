# Prismac TCG Online Server (Oracle Cloud Always Free / VPS)

Servidor WebSocket leve em Node.js para o modo online do Pokémon TCG RPG:
- **Duelos PvP & Trocas Globais** (salas públicas, privadas e busca rápida)
- **Mundo Online** (5 salas × 30 jogadores com liberação sequencial)
- **Convites Diretos no Mapa** (duelo e troca ao interagir com amigos)
- **Modo Espectador ao Vivo** (snapshots + animações em tempo real direto da RAM)

## Como subir grátis 24/7 na Oracle Cloud Always Free (~5 minutos)

1. Crie uma conta gratuita em https://cloud.oracle.com (Always Free).
2. No painel: **Compute → Instances → Create Instance**:
   - **Image:** Ubuntu 22.04 ou 24.04
   - **Shape:** `VM.Standard.A1.Flex` (Ampere ARM — Always Free: até 4 OCPUs e 24 GB RAM; 1 OCPU + 6 GB já aguenta milhares de players!) ou `VM.Standard.E2.1.Micro` (Always Free)
   - Baixe a chave SSH (`.key`) e clique em **Create**.
3. **Abrir a porta 8080 na Oracle Cloud:**
   - Na página da instância → clique na **Subnet** → **Default Security List** → **Add Ingress Rules**:
     - Source CIDR: `0.0.0.0/0`
     - Destination Port Range: `8080`
     - Protocol: `TCP`
4. **Conectar via SSH e instalar:**
   ```bash
   ssh -i sua-chave.key ubuntu@SEU_IP_PUBLICO

   # Instala Node.js 20 + PM2 (mantém rodando 24/7)
   curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
   sudo apt-get install -y nodejs
   sudo npm install -g pm2

   # Libera porta 8080 no firewall do Ubuntu
   sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 8080 -j ACCEPT
   sudo netfilter-persistent save 2>/dev/null || true
   ```
5. **Enviar a pasta `online-server` e ligar 24/7:**
   ```bash
   # No seu PC (PowerShell), envia os arquivos para a VM:
   scp -i sua-chave.key -r online-server ubuntu@SEU_IP_PUBLICO:~/online-server

   # Na VM da Oracle:
   cd ~/online-server
   npm install
   pm2 start server.js --name prismac-online
   pm2 save
   pm2 startup
   ```
6. **Testar no navegador:** abra `http://SEU_IP_PUBLICO:8080/health` — se aparecer `{"ok":true,...}`, está 100% online!
7. **Conectar o jogo:** cole `ws://SEU_IP_PUBLICO:8080` em `DEFAULT_WS_SERVER_URL` no arquivo `resources/app/public/net.js`!
