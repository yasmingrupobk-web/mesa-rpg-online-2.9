const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const https = require('https');
const nodemailer = require('nodemailer');
const { Pool } = require('pg');

let sharp = null;
try {
    sharp = require('sharp');
} catch (err) {
    console.warn('[Mesa RPG] sharp não disponível; processamento de imagem funcionará em modo passthrough.', err?.message);
}

const app = express();
const server = http.createServer(app);

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || '';
const DATA_FILE = process.env.ROOMS_DATA_FILE || path.join(__dirname, '.runtime', 'rooms.json');

// V6 Approval
const V6_APPROVAL_EMAIL = process.env.V6_APPROVAL_EMAIL || 'v.f.lune@gmail.com';
const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '465', 10);
const SMTP_SECURE = process.env.SMTP_SECURE === 'true' || SMTP_PORT === 465;
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';

// TURN configuration
const TURN_URL = process.env.TURN_URL || '';
const TURN_USERNAME = process.env.TURN_USERNAME || '';
const TURN_CREDENTIAL = process.env.TURN_CREDENTIAL || '';

function getRtcConfig() {
    const iceServers = [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
    ];
    if (TURN_URL) {
        iceServers.push({
            urls: TURN_URL,
            username: TURN_USERNAME,
            credential: TURN_CREDENTIAL
        });
    }
    return {
        iceServers,
        iceCandidatePoolSize: 8,
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require'
    };
}

// -------------------------------------------------------------
// Persistência (PostgreSQL com fallback em arquivo JSON)
// -------------------------------------------------------------
let pgPool = null;
if (DATABASE_URL) {
    try {
        let ssl = undefined;
        if (process.env.DATABASE_TLS_ENABLED === 'true' || process.env.PGSSLMODE === 'require') {
            ssl = { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'true' };
        } else if (process.env.PGSSLMODE === 'disable' || process.env.DATABASE_TLS_ENABLED === 'false') {
            ssl = false;
        } else {
            ssl = { rejectUnauthorized: false };
        }
        pgPool = new Pool({
            connectionString: DATABASE_URL,
            ssl
        });
        pgPool.query(`
            CREATE TABLE IF NOT EXISTS rooms (
                room_id VARCHAR(255) PRIMARY KEY,
                data JSONB NOT NULL,
                updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        `).then(() => {
            console.log('📦 Banco PostgreSQL conectado e tabela inicializada.');
        }).catch(err => {
            console.warn('⚠️ Falha ao inicializar PostgreSQL, usando fallback local:', err.message);
            pgPool = null;
        });
    } catch (err) {
        console.warn('⚠️ Erro ao configurar Pool PostgreSQL:', err.message);
        pgPool = null;
    }
}

const rooms = {};
const pendingV6Approvals = {};

function ensureRuntimeDir() {
    const dir = path.dirname(DATA_FILE);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

function loadPersistedRooms() {
    ensureRuntimeDir();
    if (fs.existsSync(DATA_FILE)) {
        try {
            const raw = fs.readFileSync(DATA_FILE, 'utf8');
            const data = JSON.parse(raw || '{}');
            Object.assign(rooms, data);
            console.log(`📁 ${Object.keys(rooms).length} sala(s) carregada(s) do disco local.`);
        } catch (err) {
            console.warn('⚠️ Não foi possível ler arquivo de salas local:', err.message);
        }
    }
}
loadPersistedRooms();

let saveTimeout = null;
function persistRoom(roomId) {
    const room = rooms[roomId];
    if (!room) return;

    if (pgPool) {
        pgPool.query(
            `INSERT INTO rooms (room_id, data, updated_at) VALUES ($1, $2, NOW())
             ON CONFLICT (room_id) DO UPDATE SET data = $2, updated_at = NOW()`,
            [roomId, JSON.stringify(room)]
        ).catch(err => console.warn('⚠️ Erro ao salvar sala no PostgreSQL:', err.message));
    }

    clearTimeout(saveTimeout);
    saveTimeout = setTimeout(() => {
        try {
            ensureRuntimeDir();
            fs.writeFileSync(DATA_FILE, JSON.stringify(rooms, null, 2), 'utf8');
        } catch (err) {
            console.warn('⚠️ Erro ao gravar salas em arquivo local:', err.message);
        }
    }, 1000);
}

// -------------------------------------------------------------
// Normalização e Utilitários
// -------------------------------------------------------------
function normalizeCampaignKey(system, name) {
    const norm = String(name || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return `${system || 'lobisomem'}:${norm || 'mesa'}`;
}

function normalizeOwnerKey(system, campaignName, playerName) {
    const pNorm = String(playerName || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-');
    return `${normalizeCampaignKey(system, campaignName)}:${pNorm || 'anon'}`;
}

// -------------------------------------------------------------
// Express Middlewares & Routes
// -------------------------------------------------------------
app.use(express.static(path.join(__dirname)));
app.use(express.json({ limit: '10mb' }));
app.use(express.raw({ type: 'application/octet-stream', limit: '25mb' }));

app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        ok: true,
        videoProvider: 'webrtc-p2p',
        activeRooms: Object.keys(rooms).length,
        time: new Date().toISOString()
    });
});

// Upload de imagens de cenário com Sharp
app.post('/api/room-image/upload', async (req, res) => {
    try {
        const roomCode = req.headers['x-room-code'];
        const password = decodeURIComponent(req.headers['x-room-password'] || '');
        const room = rooms[roomCode];
        if (!room || room.password !== password) {
            return res.status(401).json({ ok: false, message: 'Senha inválida ou sala não encontrada.' });
        }

        let buffer = req.body;
        if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
            return res.status(400).json({ ok: false, message: 'Arquivo não recebido.' });
        }

        let outputDataUrl;
        if (sharp) {
            const webpBuf = await sharp(buffer)
                .rotate()
                .resize({ width: 3840, height: 2160, fit: 'inside', withoutEnlargement: true })
                .webp({ quality: 85 })
                .toBuffer();
            outputDataUrl = `data:image/webp;base64,${webpBuf.toString('base64')}`;
        } else {
            const mime = req.headers['content-type'] || 'image/jpeg';
            outputDataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
        }

        room.currentImage = outputDataUrl;
        persistRoom(room.id);
        io.to(room.id).emit('image-changed', { url: outputDataUrl, by: decodeURIComponent(req.headers['x-player-name'] || '') });

        res.json({ ok: true, url: outputDataUrl });
    } catch (err) {
        console.error('Erro no upload de cenário:', err);
        res.status(500).json({ ok: false, message: err.message || 'Erro ao processar imagem.' });
    }
});

app.post('/api/room-image/from-url', async (req, res) => {
    try {
        const { room: roomCode, password, url, playerName } = req.body;
        const targetRoom = rooms[roomCode];
        if (!targetRoom || targetRoom.password !== password) {
            return res.status(401).json({ ok: false, message: 'Senha inválida ou sala não encontrada.' });
        }

        targetRoom.currentImage = url;
        persistRoom(targetRoom.id);
        io.to(targetRoom.id).emit('image-changed', { url, by: playerName });

        res.json({ ok: true, url });
    } catch (err) {
        res.status(500).json({ ok: false, message: err.message });
    }
});

// V6 Authorization Flow
app.get('/api/v6-approval-status', (req, res) => {
    const id = req.query.id;
    const approval = pendingV6Approvals[id];
    if (!approval) return res.json({ status: 'expired' });
    res.json({ status: approval.status });
});

app.post('/api/v6-resend-approval', async (req, res) => {
    const { id } = req.body;
    const approval = pendingV6Approvals[id];
    if (!approval) return res.status(404).json({ ok: false, message: 'Pedido não encontrado ou expirado.' });
    const method = await sendV6ApprovalEmail(approval);
    res.json({ ok: true, email: V6_APPROVAL_EMAIL, emailMethod: method });
});

app.get('/api/v6-approval', (req, res) => {
    const { id, action } = req.query;
    const approval = pendingV6Approvals[id];
    if (!approval) {
        return res.send('<h2>⚠️ Este pedido de autorização expirou ou não existe.</h2>');
    }
    if (action === 'approve') {
        approval.status = 'approved';
        return res.send('<h2>✅ Campanha Vampiro V6 autorizada com sucesso! O narrador entrará automaticamente na mesa.</h2>');
    } else {
        approval.status = 'rejected';
        return res.send('<h2>❌ A criação da campanha Vampiro V6 foi recusada.</h2>');
    }
});

async function sendV6ApprovalEmail(approval) {
    const approveUrl = `${PUBLIC_BASE_URL}/api/v6-approval?id=${approval.id}&action=approve`;
    const rejectUrl = `${PUBLIC_BASE_URL}/api/v6-approval?id=${approval.id}&action=reject`;
    const html = `
        <div style="font-family:sans-serif;max-width:500px;margin:auto;padding:20px;background:#1a141f;color:#fff;border-radius:12px;">
            <h2 style="color:#ff5577;">🩸 Autorização de Campanha Vampiro V6</h2>
            <p>Um Narrador solicitou autorização para criar uma nova campanha:</p>
            <ul>
                <li><b>Campanha:</b> ${approval.campaignName}</li>
                <li><b>Narrador:</b> ${approval.playerName}</li>
                <li><b>Data:</b> ${new Date().toLocaleString('pt-BR')}</li>
            </ul>
            <div style="margin:25px 0;display:flex;gap:10px;">
                <a href="${approveUrl}" style="background:#00d9a5;color:#000;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold;">✔ Autorizar Campanha</a>
                <a href="${rejectUrl}" style="background:#e94560;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold;">✖ Recusar</a>
            </div>
        </div>
    `;

    if (SMTP_HOST && SMTP_USER && SMTP_PASS) {
        try {
            const transporter = nodemailer.createTransport({
                host: SMTP_HOST,
                port: SMTP_PORT,
                secure: SMTP_SECURE,
                auth: { user: SMTP_USER, pass: SMTP_PASS }
            });
            await transporter.sendMail({
                from: `"Mesa RPG" <${SMTP_USER}>`,
                to: V6_APPROVAL_EMAIL,
                subject: `🩸 Autorização V6: ${approval.campaignName}`,
                html
            });
            return 'smtp';
        } catch (err) {
            console.warn('⚠️ Falha ao enviar por SMTP, tentando FormSubmit:', err.message);
        }
    }
    return 'formsubmit';
}

// -------------------------------------------------------------
// Socket.IO Server & Realtime Engine
// -------------------------------------------------------------
const io = new Server(server, {
    cors: { origin: '*', methods: ['GET', 'POST'] },
    transports: ['websocket', 'polling'],
    maxHttpBufferSize: 1e8
});

io.on('connection', (socket) => {
    let currentRoomId = null;
    let currentEndpoint = null;

    socket.on('join-room', async (data) => {
        const {
            password, name, role, system = 'lobisomem',
            campaignName, v6ApprovalId, color, chatColor, charImage,
            deviceLabel, cameraOn = false, micOn = false
        } = data;

        const effectiveCampaign = (campaignName || data.roomName || data.room || '').trim();
        if (!effectiveCampaign || !password || !name) {
            socket.emit('room-error', 'Nome de jogador, campanha e senha são obrigatórios.');
            return;
        }

        const roomId = normalizeCampaignKey(system, effectiveCampaign);
        const ownerKey = normalizeOwnerKey(system, effectiveCampaign, name);

        // Autorização V6
        if (system === 'vampirov6' && !rooms[roomId]) {
            if (name.trim().toLowerCase() !== 'nanda salima') {
                if (!v6ApprovalId || !pendingV6Approvals[v6ApprovalId] || pendingV6Approvals[v6ApprovalId].status !== 'approved') {
                    const approvalId = 'v6-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
                    pendingV6Approvals[approvalId] = {
                        id: approvalId,
                        system,
                        campaignName: effectiveCampaign,
                        playerName: name,
                        status: 'pending',
                        createdAt: Date.now()
                    };
                    const method = await sendV6ApprovalEmail(pendingV6Approvals[approvalId]);
                    socket.emit('v6-authorization-pending', { approvalId, email: V6_APPROVAL_EMAIL, emailMethod: method });
                    return;
                }
            }
        }

        // Criar sala se não existir
        if (!rooms[roomId]) {
            if (role !== 'narrador') {
                socket.emit('room-error', 'Campanha não encontrada. Peça ao Narrador para criá-la.');
                return;
            }
            rooms[roomId] = {
                id: roomId,
                campaignName: effectiveCampaign,
                system,
                password,
                createdAt: Date.now(),
                players: {},
                mediaSources: {},
                cameraOrder: [],
                cameraNumberHidden: [],
                gridConfig: { enabled: false, size: 50, offsetX: 0, offsetY: 0, snap: false },
                sceneState: {
                    layers: { map: true, grid: true, tokens: true, objects: true, lights: true, effects: true, fog: true, templates: true, vision: true },
                    fog: { base: 'visible', ops: [] },
                    lights: [],
                    effects: [],
                    objects: [],
                    templates: [],
                    walls: [],
                    dynamicLighting: { enabled: false, visionSquares: 8 },
                    dayNight: { enabled: false, minutes: 720, daySfxId: '', nightSfxId: '' }
                },
                currentImage: null,
                tokens: [],
                sharedMusic: [],
                sharedSfx: [],
                musicState: { trackId: null, playing: false, position: 0, loop: true },
                sfxState: { trackId: null, playing: false, loop: false },
                sheets: {},
                rollHistory: [],
                chatHistory: []
            };
        }

        const room = rooms[roomId];

        // Validar senha
        if (room.password !== password) {
            socket.emit('room-error', 'Senha incorreta da campanha!');
            return;
        }

        currentRoomId = roomId;
        socket.join(roomId);

        // Identificar aparelhos do mesmo jogador
        const existingEndpoints = Object.values(room.players).filter(p => p.ownerKey === ownerKey);
        const deviceIndex = existingEndpoints.length + 1;

        currentEndpoint = {
            id: socket.id,
            ownerKey,
            name: name.trim(),
            role: role === 'narrador' ? 'narrador' : 'jogador',
            system: room.system,
            color: color || '#e94560',
            chatColor: chatColor || '',
            charImage: charImage || '',
            deviceLabel: deviceLabel || 'Computador',
            cameraOn: Boolean(cameraOn),
            micOn: Boolean(micOn),
            screenSharing: false,
            deviceIndex,
            webrtcReady: false,
            joinedAt: Date.now()
        };

        room.players[socket.id] = currentEndpoint;

        // Se for o primeiro aparelho ou se não houver fonte definida, define como fonte
        if (!room.mediaSources[ownerKey] || deviceIndex === 1) {
            room.mediaSources[ownerKey] = socket.id;
        }

        // Atualizar lista de ordem das câmeras
        if (!room.cameraOrder.includes(ownerKey)) {
            room.cameraOrder.push(ownerKey);
        }

        // Sheet do jogador
        const mySheet = room.sheets[ownerKey] || null;

        socket.emit('room-joined', {
            room: roomId,
            campaignName: room.campaignName,
            roomName: room.campaignName,
            system: room.system,
            ownerKey,
            sheetKey: ownerKey,
            players: room.players,
            mediaSources: room.mediaSources,
            cameraOrder: room.cameraOrder,
            cameraNumberHidden: room.cameraNumberHidden,
            gridConfig: room.gridConfig,
            sceneState: room.sceneState,
            currentImage: room.currentImage,
            tokens: room.tokens,
            sharedMusic: room.sharedMusic.map(m => ({ id: m.id, name: m.name, addedBy: m.addedBy, isShared: true })),
            sharedSfx: room.sharedSfx.map(s => ({ id: s.id, name: s.name, category: s.category, addedBy: s.addedBy })),
            musicState: room.musicState,
            sfxState: room.sfxState,
            mySheet,
            rollHistory: room.rollHistory.slice(-50),
            rtcConfig: getRtcConfig()
        });

        socket.to(roomId).emit('user-joined', {
            ...currentEndpoint,
            samePlayer: existingEndpoints.length > 0
        });

        persistRoom(roomId);
    });

    // Sinalização de prontidão WebRTC
    socket.on('webrtc-ready', () => {
        if (!currentRoomId || !rooms[currentRoomId] || !currentEndpoint) return;
        currentEndpoint.webrtcReady = true;
        socket.to(currentRoomId).emit('webrtc-peer-ready', { id: socket.id });
    });

    socket.on('webrtc-reset-request', (data) => {
        if (data?.target && currentRoomId && currentEndpoint && rooms[currentRoomId]?.players?.[data.target] && data.target !== socket.id) {
            socket.to(data.target).emit('webrtc-reset-request', { from: socket.id, reason: data.reason });
        }
    });

    // Dados 3D
    socket.on('dice-roll-request', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        const { diceMode = '6', totalPool = 1, hungerCount = 0, difficulty = 6, minSuccess = 1, criticalCount = 2 } = data;
        const pool = Math.max(1, Math.min(10, parseInt(totalPool) || 1));
        const hunger = Math.max(0, Math.min(pool, parseInt(hungerCount) || 0));

        let logicalSides = parseInt(diceMode) || 20;
        let mode = 'normal';
        if (diceMode === 'v5') { logicalSides = 10; mode = 'v5'; }
        else if (room.system === 'vampirov6') { logicalSides = 10; mode = 'v6'; }
        else if (logicalSides === 20) mode = 'd20';
        else if (logicalSides === 100) mode = 'd100';

        const resultsDetailed = Array.from({ length: pool }, (_, i) => ({
            value: Math.floor(Math.random() * logicalSides) + 1,
            hunger: mode === 'v5' && i >= (pool - hunger)
        }));

        const rollId = 'roll-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
        const rollPayload = {
            rollId,
            who: currentEndpoint?.name || 'Jogador',
            rollerOwnerKey: currentEndpoint?.ownerKey,
            diceMode,
            diceType: logicalSides,
            mode,
            totalPool: pool,
            hungerCount: hunger,
            difficulty,
            minSuccess,
            criticalCount,
            resultsDetailed,
            createdAt: Date.now()
        };

        room.rollHistory.push(rollPayload);
        if (room.rollHistory.length > 100) room.rollHistory.shift();

        io.to(currentRoomId).emit('dice-roll-start', rollPayload);
        persistRoom(currentRoomId);
    });

    // Re-rolar falhas V5
    socket.on('v5-reroll-failures-request', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        const lastRoll = room.rollHistory.find(r => r.rollId === data.rollId);
        if (!lastRoll || lastRoll.mode !== 'v5' || lastRoll.rerollUsed) {
            socket.emit('dice-reroll-error', 'Esta jogada não permite re-rolagem.');
            return;
        }

        lastRoll.rerollUsed = true;
        const diff = Number(lastRoll.difficulty) || 6;
        const newResults = lastRoll.resultsDetailed.map(d => {
            if (!d.hunger && d.value < diff) {
                return { value: Math.floor(Math.random() * 10) + 1, hunger: false, rerolled: true };
            }
            return d;
        });

        const rerollId = 'roll-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
        const rollPayload = {
            rollId: rerollId,
            rerollOf: lastRoll.rollId,
            who: currentEndpoint?.name || 'Jogador',
            rollerOwnerKey: currentEndpoint?.ownerKey,
            diceMode: 'v5',
            diceType: 10,
            mode: 'v5',
            totalPool: lastRoll.totalPool,
            hungerCount: lastRoll.hungerCount,
            difficulty: lastRoll.difficulty,
            minSuccess: lastRoll.minSuccess,
            criticalCount: lastRoll.criticalCount,
            resultsDetailed: newResults,
            createdAt: Date.now()
        };

        room.rollHistory.push(rollPayload);
        if (room.rollHistory.length > 100) room.rollHistory.shift();

        io.to(currentRoomId).emit('dice-roll-start', rollPayload);
        persistRoom(currentRoomId);
    });

    // Mapa e Cenário
    socket.on('scene-command', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        const { command, payload } = data;
        const sc = room.sceneState;

        if (command === 'layers-set') Object.assign(sc.layers, payload.layers || {});
        else if (command === 'fog-reset') sc.fog = { base: payload.base === 'hidden' ? 'hidden' : 'visible', ops: [] };
        else if (command === 'fog-op' && payload.op) {
            sc.fog.ops.push(payload.op);
            if (sc.fog.ops.length > 350) sc.fog.ops = sc.fog.ops.slice(-350);
        }
        else if (command === 'light-upsert') {
            const i = sc.lights.findIndex(x => x.id === payload.item?.id);
            if (i >= 0) sc.lights[i] = payload.item; else if (payload.item) sc.lights.push(payload.item);
        }
        else if (command === 'light-remove') sc.lights = sc.lights.filter(x => x.id !== payload.id);
        else if (command === 'effect-upsert') {
            const i = sc.effects.findIndex(x => x.id === payload.item?.id);
            if (i >= 0) sc.effects[i] = payload.item; else if (payload.item) sc.effects.push(payload.item);
        }
        else if (command === 'effect-remove') sc.effects = sc.effects.filter(x => x.id !== payload.id);
        else if (command === 'object-upsert') {
            const i = sc.objects.findIndex(x => x.id === payload.item?.id);
            if (i >= 0) sc.objects[i] = payload.item; else if (payload.item) sc.objects.push(payload.item);
        }
        else if (command === 'object-remove') sc.objects = sc.objects.filter(x => x.id !== payload.id);
        else if (command === 'template-upsert') {
            const i = sc.templates.findIndex(x => x.id === payload.item?.id);
            if (i >= 0) sc.templates[i] = payload.item; else if (payload.item) sc.templates.push(payload.item);
        }
        else if (command === 'template-remove') sc.templates = sc.templates.filter(x => x.id !== payload.id);
        else if (command === 'day-night-set') Object.assign(sc.dayNight, payload);
        else if (command === 'dynamic-lighting-set') Object.assign(sc.dynamicLighting, payload);
        else if (command === 'wall-upsert') {
            const i = sc.walls.findIndex(x => x.id === payload.item?.id);
            if (i >= 0) sc.walls[i] = payload.item; else if (payload.item) sc.walls.push(payload.item);
        }
        else if (command === 'wall-remove') sc.walls = sc.walls.filter(x => x.id !== payload.id);
        else if (command === 'walls-clear') sc.walls = [];

        socket.to(currentRoomId).emit('scene-command', data);
        persistRoom(currentRoomId);
    });

    socket.on('scene-sync-request', () => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        socket.emit('scene-sync', {
            currentImage: room.currentImage,
            gridConfig: room.gridConfig,
            tokens: room.tokens,
            sceneState: room.sceneState,
            sharedSfx: room.sharedSfx.map(s => ({ id: s.id, name: s.name, category: s.category, addedBy: s.addedBy })),
            sfxState: room.sfxState
        });
    });

    // Tokens
    socket.on('token-added', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        room.tokens.push(data.token);
        socket.to(currentRoomId).emit('token-added', data.token);
        persistRoom(currentRoomId);
    });

    socket.on('token-moved', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        const idx = room.tokens.findIndex(t => t.id === data.token?.id);
        if (idx >= 0) room.tokens[idx] = data.token; else if (data.token) room.tokens.push(data.token);
        socket.to(currentRoomId).emit('token-moved', data.token);
        persistRoom(currentRoomId);
    });

    socket.on('token-removed', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        room.tokens = room.tokens.filter(t => t.id !== data.id);
        socket.to(currentRoomId).emit('token-removed', data.id);
        persistRoom(currentRoomId);
    });

    socket.on('update-grid-config', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        room.gridConfig = data.gridConfig;
        socket.to(currentRoomId).emit('grid-config-changed', { gridConfig: room.gridConfig, by: currentEndpoint?.name });
        persistRoom(currentRoomId);
    });

    // Câmeras e Mídia
    socket.on('set-camera-position', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        const { ownerKey, position } = data;
        const filtered = room.cameraOrder.filter(k => k !== ownerKey);
        const idx = Math.max(0, Math.min(filtered.length, (parseInt(position) || 1) - 1));
        filtered.splice(idx, 0, ownerKey);
        room.cameraOrder = filtered;
        io.to(currentRoomId).emit('camera-order-changed', { cameraOrder: room.cameraOrder });
        persistRoom(currentRoomId);
    });

    socket.on('set-camera-number-visible', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        const { ownerKey, visible } = data;
        if (!visible && !room.cameraNumberHidden.includes(ownerKey)) {
            room.cameraNumberHidden.push(ownerKey);
        } else if (visible) {
            room.cameraNumberHidden = room.cameraNumberHidden.filter(k => k !== ownerKey);
        }
        io.to(currentRoomId).emit('camera-number-visibility-changed', { cameraNumberHidden: room.cameraNumberHidden });
        persistRoom(currentRoomId);
    });

    socket.on('select-media-source', (data) => {
        if (!currentRoomId || !rooms[currentRoomId] || !currentEndpoint) return;
        const room = rooms[currentRoomId];
        const { socketId } = data;
        const selectedEndpoint = room.players[socketId];
        if (!selectedEndpoint || selectedEndpoint.ownerKey !== currentEndpoint.ownerKey) return;
        room.mediaSources[currentEndpoint.ownerKey] = socketId;
        const endpoints = Object.values(room.players).filter(p => p.ownerKey === currentEndpoint.ownerKey);
        io.to(currentRoomId).emit('media-source-selected', {
            ownerKey: currentEndpoint.ownerKey,
            socketId,
            deviceCount: endpoints.length
        });
        persistRoom(currentRoomId);
    });

    socket.on('media-state', (data) => {
        if (!currentRoomId || !rooms[currentRoomId] || !currentEndpoint) return;
        const room = rooms[currentRoomId];
        const activeSource = room.mediaSources[currentEndpoint.ownerKey];
        if (activeSource && activeSource !== socket.id && (data.cameraOn || data.micOn || data.screenSharing)) {
            socket.emit('media-source-enforced', {
                ownerKey: currentEndpoint.ownerKey,
                socketId: activeSource
            });
            Object.assign(currentEndpoint, { cameraOn: false, micOn: false, screenSharing: false });
        } else {
            Object.assign(currentEndpoint, {
                cameraOn: Boolean(data.cameraOn),
                micOn: Boolean(data.micOn),
                screenSharing: Boolean(data.screenSharing)
            });
        }
        socket.to(currentRoomId).emit('media-state', {
            id: socket.id,
            cameraOn: currentEndpoint.cameraOn,
            micOn: currentEndpoint.micOn,
            screenSharing: currentEndpoint.screenSharing
        });
    });

    socket.on('change-border', (data) => {
        if (!currentRoomId || !rooms[currentRoomId] || !currentEndpoint) return;
        currentEndpoint.color = data.color;
        io.to(currentRoomId).emit('border-changed', {
            id: socket.id,
            ownerKey: currentEndpoint.ownerKey,
            color: data.color
        });
        persistRoom(currentRoomId);
    });

    socket.on('change-char-image', (data) => {
        if (!currentRoomId || !rooms[currentRoomId] || !currentEndpoint) return;
        currentEndpoint.charImage = data.url;
        io.to(currentRoomId).emit('char-image-changed', {
            id: socket.id,
            ownerKey: currentEndpoint.ownerKey,
            url: data.url
        });
        persistRoom(currentRoomId);
    });

    // Ficha
    socket.on('update-sheet', (data) => {
        if (!currentRoomId || !rooms[currentRoomId] || !currentEndpoint) return;
        const room = rooms[currentRoomId];
        room.sheets[currentEndpoint.ownerKey] = data.sheet;
        socket.to(currentRoomId).emit('sheet-updated', {
            key: currentEndpoint.ownerKey,
            sheet: data.sheet
        });
        persistRoom(currentRoomId);
    });

    // Música e SFX
    socket.on('share-music', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        room.sharedMusic.push(data.track);
        socket.to(currentRoomId).emit('shared-music', { track: { id: data.track.id, name: data.track.name, addedBy: data.track.addedBy, isShared: true } });
        persistRoom(currentRoomId);
    });

    socket.on('music-track-request', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const track = rooms[currentRoomId].sharedMusic.find(t => t.id === data.trackId);
        if (track) socket.emit('music-track-data', { track });
    });

    socket.on('music-control', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        if (data.action === 'play') room.musicState = { trackId: data.trackId, playing: true, position: data.position || 0, loop: data.loop !== false };
        else if (data.action === 'pause') room.musicState.playing = false;
        else if (data.action === 'loop') room.musicState.loop = Boolean(data.loop);
        socket.to(currentRoomId).emit('music-state', room.musicState);
    });

    socket.on('music-sync-request', () => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        socket.emit('music-state', rooms[currentRoomId].musicState);
    });

    socket.on('remove-music', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        room.sharedMusic = room.sharedMusic.filter(t => t.id !== data.trackId);
        if (room.musicState.trackId === data.trackId) {
            room.musicState = { trackId: null, playing: false, position: 0, loop: true };
        }
        io.to(currentRoomId).emit('music-removed', { trackId: data.trackId, musicState: room.musicState });
        persistRoom(currentRoomId);
    });

    socket.on('share-sfx', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        room.sharedSfx.push(data.track);
        socket.to(currentRoomId).emit('sfx-shared', { track: { id: data.track.id, name: data.track.name, category: data.track.category, addedBy: data.track.addedBy } });
        persistRoom(currentRoomId);
    });

    socket.on('sfx-track-request', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const track = rooms[currentRoomId].sharedSfx.find(t => t.id === data.trackId);
        if (track) socket.emit('sfx-track-data', { track });
    });

    socket.on('sfx-play', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        room.sfxState = { trackId: data.trackId, playing: true, loop: Boolean(data.loop) };
        socket.to(currentRoomId).emit('sfx-play', data);
    });

    socket.on('sfx-stop', () => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        rooms[currentRoomId].sfxState = { trackId: null, playing: false, loop: false };
        socket.to(currentRoomId).emit('sfx-stop');
    });

    socket.on('remove-sfx', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        room.sharedSfx = room.sharedSfx.filter(t => t.id !== data.trackId);
        if (room.sfxState.trackId === data.trackId) {
            room.sfxState = { trackId: null, playing: false, loop: false };
        }
        io.to(currentRoomId).emit('sfx-removed', { trackId: data.trackId, sfxState: room.sfxState });
        persistRoom(currentRoomId);
    });

    // Chat
    socket.on('chat-message', (data) => {
        if (!currentRoomId || !rooms[currentRoomId]) return;
        const room = rooms[currentRoomId];
        const msg = {
            author: currentEndpoint?.name || data.author || 'Anônimo',
            text: String(data.text || ''),
            time: data.time || new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }),
            color: currentEndpoint?.chatColor || currentEndpoint?.color || ''
        };
        room.chatHistory.push(msg);
        if (room.chatHistory.length > 150) room.chatHistory.shift();
        socket.to(currentRoomId).emit('chat-message', msg);
    });

    // WebRTC Signaling
    const relayToRoomPeer = (event, data, payload) => {
        if (!currentRoomId || !currentEndpoint || !data?.target) return;
        const room = rooms[currentRoomId];
        if (!room?.players?.[data.target] || data.target === socket.id) return;
        socket.to(data.target).emit(event, payload);
    };
    socket.on('webrtc-offer', (data) => relayToRoomPeer('webrtc-offer', data, { from: socket.id, offer: data.offer }));
    socket.on('webrtc-answer', (data) => relayToRoomPeer('webrtc-answer', data, { from: socket.id, answer: data.answer }));
    socket.on('webrtc-ice', (data) => relayToRoomPeer('webrtc-ice', data, { from: socket.id, candidate: data.candidate }));
    socket.on('webrtc-reconnect-request', (data) => relayToRoomPeer('webrtc-reconnect-request', data, { from: socket.id }));

    // Desconexão
    socket.on('disconnect', () => {
        if (!currentRoomId || !rooms[currentRoomId] || !currentEndpoint) return;
        const room = rooms[currentRoomId];
        delete room.players[socket.id];

        const ownerKey = currentEndpoint.ownerKey;
        const remainingForOwner = Object.values(room.players).filter(p => p.ownerKey === ownerKey);

        if (room.mediaSources[ownerKey] === socket.id) {
            room.mediaSources[ownerKey] = remainingForOwner[0]?.id || null;
            if (remainingForOwner[0]) {
                io.to(currentRoomId).emit('media-source-selected', {
                    ownerKey,
                    socketId: remainingForOwner[0].id,
                    deviceCount: remainingForOwner.length
                });
            }
        }

        io.to(currentRoomId).emit('user-left', {
            id: socket.id,
            name: currentEndpoint.name,
            ownerKey,
            ownerStillOnline: remainingForOwner.length > 0
        });

        persistRoom(currentRoomId);
    });
});

server.listen(PORT, HOST, () => {
    console.log(`🚀 Mesa RPG Online V22.2 rodando em http://${HOST}:${PORT}`);
    console.log(`📁 Servindo arquivos estáticos de: ${__dirname}`);
});
