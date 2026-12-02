const express = require('express');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    delay,
    Browsers
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');

const app = express();
app.use(express.json());

const sessionStatus = {};
const activeSockets = {};

// Health check route (Render checks this to verify the server is live)
app.get('/', (req, res) => {
    res.send('WhatsApp Pairing Server is Live!');
});

async function startSocket(number, requestCode) {
    const sessionDir = `./sessions/${number}`;

    if (activeSockets[number]) {
        try { activeSockets[number].end(); } catch (_) {}
        delete activeSockets[number];
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: Browsers.ubuntu('Chrome')
    });

    activeSockets[number] = sock;
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;

        if (connection === 'connecting') {
            if (sessionStatus[number] !== 'Waiting for pairing...') {
                sessionStatus[number] = 'Connecting...';
            }
        } else if (connection === 'open') {
            sessionStatus[number] = 'Connected';
            console.log(`[+] Connected: ${number}`);
        } else if (connection === 'close') {
            const code = lastDisconnect?.error?.output?.statusCode;
            if (code !== DisconnectReason.loggedOut) {
                sessionStatus[number] = 'Reconnecting...';
                await delay(1500);
                startSocket(number, false);
            } else {
                sessionStatus[number] = 'Disconnected';
                delete activeSockets[number];
                fs.rmSync(sessionDir, { recursive: true, force: true });
            }
        }
    });

    if (requestCode && !sock.authState.creds.registered) {
        sessionStatus[number] = 'Waiting for pairing...';
        await delay(3000);
        const code = await sock.requestPairingCode(number);
        return { status: true, code: code, pairingStatus: sessionStatus[number] };
    }

    if (sock.authState.creds.registered) {
        return { status: true, code: 'PAIRED', pairingStatus: sessionStatus[number] || 'Connecting...' };
    }

    return { status: true, pairingStatus: sessionStatus[number] || 'Initializing' };
}

app.get('/pair', async (req, res) => {
    const number = (req.query.number || '').replace(/[^0-9]/g, '');
    if (number.length < 8) {
        return res.status(400).json({ status: false, error: 'Invalid phone number' });
    }

    if (sessionStatus[number] !== 'Connected' && fs.existsSync(`./sessions/${number}`)) {
        fs.rmSync(`./sessions/${number}`, { recursive: true, force: true });
    }

    try {
        const result = await startSocket(number, true);
        res.json(result);
    } catch (err) {
        sessionStatus[number] = 'Error';
        res.status(500).json({ status: false, error: err.message });
    }
});

app.get('/status', (req, res) => {
    const number = (req.query.number || '').replace(/[^0-9]/g, '');
    res.json({
        status: true,
        pairingStatus: sessionStatus[number] || 'Not Connected'
    });
});

app.post('/send', async (req, res) => {
    const from = (req.body.from || '').replace(/[^0-9]/g, '');
    const to = (req.body.to || '').replace(/[^0-9]/g, '');
    const message = (req.body.message || '').trim();

    if (!from || to.length < 8 || !message) {
        return res.status(400).json({ status: false, error: 'Your number, recipient number, and message are required' });
    }

    const sock = activeSockets[from];
    if (!sock || sessionStatus[from] !== 'Connected') {
        return res.status(400).json({ status: false, error: 'Your WhatsApp is not connected. Pair first!' });
    }

    try {
        const [check] = await sock.onWhatsApp(to);
        if (!check || !check.exists) {
            return res.status(404).json({ status: false, error: 'Recipient is not on WhatsApp' });
        }

        await sock.sendMessage(check.jid || `${to}@s.whatsapp.net`, { text: message });
        res.json({ status: true, message: `Sent to ${to}` });
    } catch (err) {
        res.status(500).json({ status: false, error: err.message });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
});
