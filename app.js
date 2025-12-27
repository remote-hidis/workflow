/*****************************************************************
 * WHATSAPP GATEWAY + WORKFLOW ENGINE
 * SAFE UNIFIED app.js (Dashboard Untouched)
 *****************************************************************/

require('dotenv').config();

/* =========================
   DEPENDENCIES
========================= */
const {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');

const express = require('express');
const session = require('express-session');
const cors = require('cors');
const pino = require('pino');
const QRCode = require('qrcode');
const mysql = require('mysql2/promise');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

/* =========================
   APP INIT
========================= */
const app = express();
const PORT = process.env.PORT || 3000;

/* =========================
   DATABASE
========================= */
const db = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASS || 'kebersamaan',
  database: process.env.DB_NAME || 'wa_baileys',
  charset: 'utf8mb4'
});

/* =========================
   EXPRESS CONFIG
========================= */
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: 'secret_dashboard_tetap',
  resave: false,
  saveUninitialized: true
}));

/* =========================
   GLOBAL STATE
========================= */
const sessions = new Map();
const qrCodes = new Map();

const SESSIONS_DIR = path.join(__dirname, 'wa_sessions');
if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

/* ==============================================================
   WORKFLOW ENGINE (PATCHED & STABLE)
============================================================== */
const workflowEngine = {

  async checkTrigger(sessionId, message, jid, sock) {
    const msgText = String(message || '').toLowerCase().trim();
    const userId = jid.split('@')[0];

    const activeState = await this.getActiveState(userId, sessionId);

    // COMMAND GLOBAL
    if (activeState && msgText === 'batal') {
      await this.endWorkflow(activeState.id, 'cancelled');
      await sock.sendMessage(jid, { text: '❌ Workflow dibatalkan.' });
      return true;
    }

    // LANJUTKAN WORKFLOW
    if (activeState) {
      return await this.processWorkflowStep(activeState, msgText, jid, sock);
    }

    // TRIGGER WORKFLOW (FLEKSIBEL)
    const [flows] = await db.execute(
      `SELECT * FROM workflows
       WHERE user_id = ?
       AND is_active = 1
       AND ? LIKE CONCAT(trigger_keyword, '%')
       ORDER BY LENGTH(trigger_keyword) DESC
       LIMIT 1`,
      [sessionId, msgText]
    );

    if (flows.length) {
      return await this.startWorkflow(flows[0], jid, sock);
    }

    return false;
  },

  async startWorkflow(workflow, jid, sock) {
    const userId = jid.split('@')[0];

    const [[firstStep]] = await db.execute(
      `SELECT * FROM workflow_steps
       WHERE workflow_id = ?
       ORDER BY step_order ASC
       LIMIT 1`,
      [workflow.id]
    );
    if (!firstStep) return false;

    const [res] = await db.execute(
      `INSERT INTO workflow_states
       (workflow_id, user_id, current_step_id, session_data, status)
       VALUES (?, ?, ?, ?, 'active')`,
      [workflow.id, userId, firstStep.id, JSON.stringify({})]
    );

    await this.executeStep(firstStep, userId, jid, sock, {});
    return true;
  },

  async processWorkflowStep(state, userInput, jid, sock) {
    const userId = jid.split('@')[0];
    const sessionData = JSON.parse(state.session_data || '{}');

    // UPDATE INTERAKSI TERAKHIR
    await db.execute(
      'UPDATE workflow_states SET last_interaction = NOW() WHERE id = ?',
      [state.id]
    );

    const [[currentStep]] = await db.execute(
      'SELECT * FROM workflow_steps WHERE id = ?',
      [state.current_step_id]
    );

    if (!currentStep) {
      await this.endWorkflow(state.id, 'abandoned');
      return true;
    }

    let nextStepId = null;

    switch (currentStep.step_type) {

      case 'question':
        sessionData[`step_${currentStep.id}`] = userInput;
        nextStepId = currentStep.next_step_id;
        break;

      case 'menu': {
        const options = JSON.parse(currentStep.options || '[]');

        const selected = options.find((opt, i) =>
          userInput === String(i + 1) ||
          userInput === String(opt.key || '').toLowerCase()
        );

        if (!selected) {
          await this.executeStep(currentStep, userId, jid, sock, sessionData);
          return true;
        }

        sessionData[`step_${currentStep.id}`] = selected.label;
        nextStepId = selected.next_step_id || currentStep.next_step_id;
        break;
      }

      case 'condition':
        nextStepId = this.evaluateCondition(currentStep, sessionData)
          ? currentStep.next_step_id
          : null;
        break;

      default:
        nextStepId = currentStep.next_step_id;
    }

    await db.execute(
      'UPDATE workflow_states SET session_data = ?, current_step_id = ? WHERE id = ?',
      [JSON.stringify(sessionData), nextStepId, state.id]
    );

    if (!nextStepId) {
      await this.endWorkflow(state.id, 'completed');
      return true;
    }

    const [[nextStep]] = await db.execute(
      'SELECT * FROM workflow_steps WHERE id = ?',
      [nextStepId]
    );

    if (nextStep) {
      await this.executeStep(nextStep, userId, jid, sock, sessionData);
    }

    return true;
  },

  async executeStep(step, userId, jid, sock, sessionData) {
    const text = this.parseVariables(step.content || '', sessionData);

    switch (step.step_type) {

      case 'message':
      case 'question':
        await sock.sendMessage(jid, { text });
        break;

      case 'menu': {
        const options = JSON.parse(step.options || '[]');
        let msg = text + '\n\n';
        options.forEach((o, i) => {
          msg += `${i + 1}. ${o.label}\n`;
        });
        await sock.sendMessage(jid, { text: msg });
        break;
      }

      case 'action':
        await this.executeAction(step, userId, jid, sock, sessionData);
        break;
    }
  },

  evaluateCondition(step, sessionData) {
    if (!step.condition_variable) return false;
    const val = sessionData[step.condition_variable];

    switch (step.condition_operator) {
      case 'contains':
        return String(val || '').includes(step.condition_value);
      case 'not_empty':
        return !!val;
      default:
        return val == step.condition_value;
    }
  },

  parseVariables(text, data) {
    return text.replace(/{(.*?)}/g, (_, key) => data[key] ?? '');
  },

  async executeAction(step, userId, jid, sock, sessionData) {
    const opt = JSON.parse(step.options || '{}');

    if (opt.type === 'send_message') {
      await sock.sendMessage(jid, {
        text: this.parseVariables(opt.message || '', sessionData)
      });
    }

    if (opt.type === 'http_request') {
      await axios({
        method: opt.method || 'POST',
        url: opt.url,
        data: sessionData
      });
    }

    if (opt.type === 'save_to_db') {
      if (!String(opt.query || '').toLowerCase().startsWith('insert')) {
        throw new Error('Only INSERT query allowed');
      }
      await db.execute(opt.query, opt.params || []);
    }
  },

  async getActiveState(userId, sessionId) {
    const [rows] = await db.execute(
      `SELECT ws.*
       FROM workflow_states ws
       JOIN workflows w ON ws.workflow_id = w.id
       WHERE ws.user_id = ?
       AND w.user_id = ?
       AND ws.status = 'active'
       ORDER BY ws.last_interaction DESC
       LIMIT 1`,
      [userId, sessionId]
    );
    return rows[0] || null;
  },

  async endWorkflow(id, status) {
    await db.execute(
      'UPDATE workflow_states SET status = ? WHERE id = ?',
      [status, id]
    );
  }

};

    if (!firstStep) return false;

    const userId = jid.split('@')[0];

    const [res] = await db.execute(
      `INSERT INTO workflow_states
       (workflow_id, user_id, current_step_id, session_data, status)
       VALUES (?, ?, ?, ?, 'active')`,
      [workflow.id, userId, firstStep.id, JSON.stringify({})]
    );

    await this.executeStep(firstStep, userId, jid, sock, {});
    return true;
  },

  async processWorkflowStep(state, userInput, jid, sock) {
    const userId = jid.split('@')[0];
    const sessionData = JSON.parse(state.session_data || '{}');

    // UPDATE LAST INTERACTION
    await db.execute(
      'UPDATE workflow_states SET last_interaction = NOW() WHERE id = ?',
      [state.id]
    );

    const [[currentStep]] = await db.execute(
      'SELECT * FROM workflow_steps WHERE id = ?',
      [state.current_step_id]
    );

    if (!currentStep) {
      await this.endWorkflow(state.id, 'abandoned');
      return true;
    }

    let nextStepId = null;

    switch (currentStep.step_type) {

      case 'question':
        sessionData[`step_${currentStep.id}`] = userInput;
        nextStepId = currentStep.next_step_id;
        break;

      case 'menu': {
        const options = JSON.parse(currentStep.options || '[]');
        const selected = options.find((opt, i) =>
          userInput === String(i + 1) ||
          userInput === opt.key?.toLowerCase()
        );

        if (!selected) {
          await this.executeStep(currentStep, userId, jid, sock, sessionData);
          return true;
        }

        sessionData[`step_${currentStep.id}`] = selected.label;
        nextStepId = selected.next_step_id || currentStep.next_step_id;
        break;
      }

      case 'condition':
        nextStepId = this.evaluateCondition(currentStep, sessionData)
          ? currentStep.next_step_id
          : null;
        break;

      default:
        nextStepId = currentStep.next_step_id;
    }

    await db.execute(
      'UPDATE workflow_states SET session_data = ?, current_step_id = ? WHERE id = ?',
      [JSON.stringify(sessionData), nextStepId, state.id]
    );

    if (!nextStepId) {
      await this.endWorkflow(state.id, 'completed');
      return true;
    }

    const [[nextStep]] = await db.execute(
      'SELECT * FROM workflow_steps WHERE id = ?',
      [nextStepId]
    );

    if (nextStep) {
      await this.executeStep(nextStep, userId, jid, sock, sessionData);
    }

    return true;
  },

  async executeStep(step, userId, jid, sock, sessionData) {
    const content = this.parseVariables(step.content || '', sessionData);

    switch (step.step_type) {

      case 'message':
      case 'question':
        await sock.sendMessage(jid, { text: content });
        break;

      case 'menu': {
        const options = JSON.parse(step.options || '[]');
        let msg = content + '\n\n';
        options.forEach((o, i) => msg += `${i + 1}. ${o.label}\n`);
        await sock.sendMessage(jid, { text: msg });
        break;
      }

      case 'action':
        await this.executeAction(step, userId, jid, sock, sessionData);
        break;
    }
  },

  evaluateCondition(step, sessionData) {
    const val = sessionData[step.condition_variable];
    switch (step.condition_operator) {
      case 'contains':
        return String(val || '').includes(step.condition_value);
      case 'not_empty':
        return !!val;
      default:
        return val == step.condition_value;
    }
  },

  parseVariables(text, data) {
    return text.replace(/{(.*?)}/g, (_, k) => data[k] ?? '');
  },

  async executeAction(step, userId, jid, sock, sessionData) {
    const opt = JSON.parse(step.options || '{}');

    if (opt.type === 'send_message') {
      await sock.sendMessage(jid, {
        text: this.parseVariables(opt.message, sessionData)
      });
    }

    if (opt.type === 'http_request') {
      await axios({
        method: opt.method || 'POST',
        url: opt.url,
        data: sessionData
      });
    }

    if (opt.type === 'save_to_db') {
      if (!opt.query?.toLowerCase().startsWith('insert')) {
        throw new Error('Only INSERT allowed');
      }
      await db.execute(opt.query, opt.params || []);
    }
  },

  async getActiveState(userId, sessionId) {
    const [rows] = await db.execute(
      `SELECT ws.*
       FROM workflow_states ws
       JOIN workflows w ON ws.workflow_id = w.id
       WHERE ws.user_id = ?
       AND w.user_id = ?
       AND ws.status = 'active'
       ORDER BY ws.last_interaction DESC
       LIMIT 1`,
      [userId, sessionId]
    );
    return rows[0] || null;
  },

  async endWorkflow(id, status) {
    await db.execute(
      'UPDATE workflow_states SET status = ? WHERE id = ?',
      [status, id]
    );
  }
};

/* ==============================================================
   WHATSAPP SESSION
============================================================== */
async function startSession(sessionId) {
  if (sessions.has(sessionId)) return;

  const { state, saveCreds } = await useMultiFileAuthState(
    path.join(SESSIONS_DIR, sessionId)
  );
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    auth: state,
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false
  });

  sessions.set(sessionId, sock);
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, qr }) => {
    if (qr) QRCode.toDataURL(qr).then(q => qrCodes.set(sessionId, q));
    if (connection === 'open') qrCodes.delete(sessionId);
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    const msg = messages[0];
    if (!msg.message || msg.key.fromMe) return;

    const jid = msg.key.remoteJid;
    const text = msg.message.conversation ||
      msg.message.extendedTextMessage?.text || '';

    const handled =
      await workflowEngine.checkTrigger(sessionId, text, jid, sock);
    if (handled) return;

    // ⚠️ AUTO-REPLY / PPDB / LOGIC LAIN TETAP DI SINI (TIDAK DIUBAH)
  });
}
// ==========================================
// BAILEYS ENGINE
// ==========================================
async function createSession(sessionId) {
    if (sessions.has(sessionId)) return;
    const folderPath = path.join(SESSIONS_DIR, `auth_info_${sessionId}`);
    const { state, saveCreds } = await useMultiFileAuthState(folderPath);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version, auth: state, printQRInTerminal: false,
        logger: pino({ level: 'silent' }),
        browser: ['WAFI-GTW-NGANJUK', 'Chrome', '1.0.0']
    });

    sessions.set(sessionId, sock);
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) qrCodes.set(sessionId, await QRCode.toDataURL(qr));
        if (connection === 'open') qrCodes.delete(sessionId);
        if (connection === 'close') {
            const reason = lastDisconnect?.error?.output?.statusCode;
            sessions.delete(sessionId);
            if (reason !== DisconnectReason.loggedOut) setTimeout(() => createSession(sessionId), 5000);
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify' || !messages[0].message || messages[0].key.fromMe) return;
        const m = messages[0]; const jid = m.key.remoteJid;
        const msgText = (m.message.conversation || m.message.extendedTextMessage?.text || '').toLowerCase();
        const filePath = path.join(CHATS_DIR, `${sessionId}.json`);

        // Simpan Log Chat ke File
        let chats = []; if(fs.existsSync(filePath)) try { chats = JSON.parse(fs.readFileSync(filePath, 'utf8') || '[]'); } catch(e){}
        chats.unshift({ from: jid.split('@')[0], pushName: m.pushName || 'User', message: msgText, timestamp: new Date() });
        fs.writeFileSync(filePath, JSON.stringify(chats.slice(0, 50)));

        // ==========================================
        // WORKFLOW HANDLER (NEW)
        // ==========================================
        const workflowProcessed = await workflowEngine.checkTrigger(sessionId, msgText, jid, sock);
        if (workflowProcessed) {
            console.log(`Workflow processed for ${jid}`);
            return;
        }

        // -----------------------------------------------------------------------
        // UPDATE FITUR: AUTO-REPLY CEK STATUS PPDB (SINKRON KOLOM F, G, H)
        // -----------------------------------------------------------------------
        if (msgText.startsWith("cek#")) {
            const namaCari = msgText.split("#")[1];
            if (namaCari) {
                // Link Google Script Mas
                const gasUrl = "https://script.google.com/macros/s/AKfycbxUk-5tISzhk82C-qux8FTYmo7gTahjzkfYVkpcnLR7HYA2CBQoiErOpx4Dk0AS-zo/exec";

                try {
                    const res = await axios.post(gasUrl, { keyword: namaCari });
                    const data = res.data;
                    if (data.found) {
                        const balasan = `🔍 *STATUS PPDB AL-ISLAM*\n\n` +
                                        `👤 Nama: *${data.nama}*\n` +
                                        `🛤️ Jalur: ${data.jalur}\n` +
                                        `📌 Status: *${data.status}*\n` +
                                        `💳 Bayar: *${data.bayar}*\n\n` +
                                        `_Data ini diupdate otomatis oleh sistem._\n` +
                                        `Cek detail: https://sites.alislam.sch.id`;
                        return await sock.sendMessage(jid, { text: balasan });
                    } else {
                        return await sock.sendMessage(jid, { text: `❌ Data *${namaCari}* tidak ditemukan.` });
                    }
                } catch (err) {
                    console.log("Gagal nembak Google Sheets: ", err.message);
                }
            }
        }
        // -----------------------------------------------------------------------

        // Auto Reply Standar dari Database MySQL
        const [rows] = await db.execute('SELECT response FROM auto_replies WHERE user_id = ? AND keyword = ?', [sessionId, msgText]);
        if (rows.length > 0) await sock.sendMessage(jid, { text: rows[0].response });
    });
}

if (fs.existsSync(SESSIONS_DIR)) {
    fs.readdirSync(SESSIONS_DIR).forEach(f => f.startsWith('auth_info_') && createSession(f.replace('auth_info_', '')));
}
// ==========================================
// EXPRESS & AUTH MIDDLEWARE
// ==========================================
app.use(cors()); app.use(express.json()); app.use(express.urlencoded({ extended: true }));
app.use(session({ secret: 'nganjuk_v5_key', resave: false, saveUninitialized: true }));

const requireAuth = (roles = []) => (req, res, next) => {
    if (!req.session?.loggedin) return res.redirect('/login');
    if (roles.length && !roles.includes(req.session.user.role)) return res.status(403).send('Forbidden');
    next();
};

const layout = (title, content, user) => `
<!DOCTYPE html><html><head><title>${title}</title><script src="https://cdn.tailwindcss.com"></script><link href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.0.0/css/all.min.css" rel="stylesheet"></head>
<body class="bg-slate-100 min-h-screen">
    <nav class="bg-slate-900 p-4 text-white flex justify-between items-center sticky top-0 z-50 shadow-xl">
        <div class="flex items-center gap-2 font-black text-emerald-400 italic tracking-widest"><i class="fas fa-bolt"></i> NGANJUK.NET</div>
        <div class="flex gap-4 text-[10px] font-bold uppercase items-center">
            <a href="${user.role === 'admin' ? '/' : '/client'}" class="hover:text-emerald-400">Dashboard</a>
            <a href="/admin/inbox" class="hover:text-emerald-400">Inbox</a>
            <a href="/admin/logs" class="hover:text-emerald-400">Logs</a>
            <a href="/admin/workflows" class="hover:text-emerald-400">Workflows</a>
            <a href="/logout" class="text-red-400 italic">Logout</a>
        </div>
    </nav>
    <div class="p-6">${content}</div>
</body></html>`;
/* ==============================================================
   ⛔ DASHBOARD ROUTES ANDA TETAP DI BAWAH INI
   ⛔ JANGAN DIUBAH
============================================================== */
// ==========================================
// ROUTES (LOGIN, SEND, VIEW)
// ==========================================
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));

app.post('/auth/login-admin', (req, res) => {
    if (req.body.username === ADMIN_USER && req.body.password === ADMIN_PASS) {
        req.session.loggedin = true; req.session.user = { role: 'admin', phone: 'SYSTEM' };
        return req.session.save(() => res.redirect('/'));
    }
    res.send('<script>alert("Login Gagal"); location="/login"</script>');
});

app.post('/auth/otp-request', async (req, res) => {
    let phone = formatPhone(req.body.phone);
    const master = sessions.get('admin');
    if (!master?.user) return res.json({ status: false, message: 'Master Offline' });
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    await db.execute('DELETE FROM otp_verifications WHERE phone = ?', [phone]);
    await db.execute('INSERT INTO otp_verifications (phone, otp) VALUES (?, ?)', [phone, otp]);
    await master.sendMessage(phone + '@s.whatsapp.net', { text: `Kode OTP Anda: *${otp}*` });
    res.json({ status: true });
});

app.post('/auth/client-otp-verify', async (req, res) => {
    let phone = formatPhone(req.body.phone); let { otp } = req.body;
    const [rows] = await db.execute('SELECT * FROM otp_verifications WHERE phone = ? AND otp = ? AND created_at > NOW() - INTERVAL 5 MINUTE', [phone, otp]);
    if (rows.length > 0) {
        await db.execute('DELETE FROM otp_verifications WHERE phone = ?', [phone]);
        let [users] = await db.execute('SELECT * FROM gateway_users WHERE phone = ?', [phone]);
        if (!users.length) {
            const apiKey = crypto.randomBytes(16).toString('hex');
            await db.execute('INSERT INTO gateway_users (phone, api_key, role) VALUES (?, ?, ?)', [phone, apiKey, 'client']);
            [users] = await db.execute('SELECT * FROM gateway_users WHERE phone = ?', [phone]);
        }
        req.session.loggedin = true; req.session.user = { role: 'client', ...users[0] };
        req.session.save(() => res.json({ status: true }));
    } else { res.json({ status: false, message: 'OTP Salah' }); }
});

app.post('/send-message', async (req, res) => {
    const { numbers, message, imageUrl, api_key } = req.body;
    let senderId = 'admin', targetSession = 'admin', isAuthorized = false;
    if (req.session?.user?.role === 'admin') { isAuthorized = true; }
    else {
        const key = api_key || req.session?.user?.api_key;
        if (key) {
            const [u] = await db.execute('SELECT * FROM gateway_users WHERE api_key = ?', [key]);
            if (u.length > 0) { isAuthorized = true; senderId = `client_${u[0].phone}`; targetSession = senderId; }
        }
    }
    if (!isAuthorized) return res.status(403).json({ status: false, message: 'Unauthorized' });
    const sock = sessions.get(targetSession);
    if (!sock?.user) return res.json({ status: false, message: 'Device Offline' });
    const list = numbers ? numbers.split(',').map(n => formatPhone(n)) : [];
    if (req.headers['referer']) res.send('<script>alert("Sent!"); window.history.back();</script>');
    else res.json({ status: true, total: list.length });

    for (const n of list) {
        let status = 'SENT';
        try {
            const jid = n + '@s.whatsapp.net';
            if (imageUrl && imageUrl.trim() !== '') {
                const resp = await axios.get(imageUrl, { responseType: 'arraybuffer' });
                await sock.sendMessage(jid, { image: Buffer.from(resp.data), caption: message });
            } else { await sock.sendMessage(jid, { text: message }); }
        } catch (e) { status = 'FAILED'; }
        await db.execute('INSERT INTO message_logs (sender_id, recipient, message, status) VALUES (?, ?, ?, ?)', [senderId, n, message, status]);
        await new Promise(r => setTimeout(r, 2000));
    }
});

app.post('/admin/send-power', (req, res) => app._router.handle({ method: 'POST', url: '/send-message', body: req.body, session: req.session, headers: req.headers }, res));

app.get('/', requireAuth(['admin']), async (req, res) => {
    const stats = getServerStats(); let devs = []; sessions.forEach((s, k) => devs.push({ id: k, online: !!s.user }));
    const content = `<div class="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8"><div class="bg-white p-6 rounded-3xl shadow-sm border-l-8 border-emerald-500"><p class="text-[10px] font-black text-slate-400 uppercase">Server Uptime</p><p class="text-2xl font-black">${stats.uptime} Min</p></div><div class="bg-white p-6 rounded-3xl shadow-sm border-l-8 border-blue-500"><p class="text-[10px] font-black text-slate-400 uppercase">RAM Free</p><p class="text-sm font-bold">${stats.ram}</p></div><div class="bg-white p-6 rounded-3xl shadow-sm border-l-8 border-purple-500"><p class="text-[10px] font-black text-slate-400 uppercase">Active Devices</p><p class="text-2xl font-black">${devs.filter(d=>d.online).length}</p></div></div><div class="grid grid-cols-1 lg:grid-cols-2 gap-8"><div class="bg-white p-8 rounded-[2.5rem] shadow-sm"><h3 class="font-black mb-6 uppercase text-xs tracking-widest text-slate-400">Master Broadcast</h3><form action="/send-message" method="POST" class="space-y-4"><input type="text" name="numbers" placeholder="628xxx, 628xxx" class="w-full bg-slate-50 p-4 rounded-2xl text-xs outline-none focus:ring-2 focus:ring-emerald-500"><textarea name="message" rows="4" placeholder="Pesan..." class="w-full bg-slate-50 p-4 rounded-2xl text-xs outline-none focus:ring-2 focus:ring-emerald-500"></textarea><button class="w-full bg-emerald-600 text-white py-4 rounded-2xl font-black text-xs uppercase shadow-lg">Send From Master</button></form></div><div class="bg-white p-8 rounded-[2.5rem] shadow-sm"><h3 class="font-black mb-6 uppercase text-xs tracking-widest text-slate-400">Device Monitor</h3><div class="space-y-2">${devs.map(d => `<div class="p-4 bg-slate-50 rounded-2xl flex justify-between items-center"><span class="font-bold text-xs uppercase">${d.id}</span><span class="w-3 h-3 rounded-full ${d.online ? 'bg-green-500 animate-pulse' : 'bg-red-400'}"></span></div>`).join('')}<a href="/scan/admin" class="block text-center p-4 bg-slate-900 text-white rounded-2xl text-[10px] font-black uppercase mt-4">Scan Master WhatsApp</a></div></div></div>`;
    res.send(layout('Admin', content, req.session.user));
});

app.get('/client', requireAuth(['client']), async (req, res) => {
    const sid = `client_${req.session.user.phone}`; const [bots] = await db.execute('SELECT * FROM auto_replies WHERE user_id = ?', [sid]);
    const active = sessions.has(sid) && sessions.get(sid).user;
    const content = `<div class="grid grid-cols-1 md:grid-cols-3 gap-6"><div class="space-y-6"><div class="bg-white p-8 rounded-[2rem] border-b-8 border-emerald-500 shadow-sm"><h2 class="font-black text-2xl text-slate-800 mb-2">${req.session.user.phone}</h2><p class="text-[10px] font-mono text-slate-400 mb-6 break-all">API-KEY: ${req.session.user.api_key}</p><a href="/scan/${sid}" class="block text-center p-4 rounded-2xl font-black text-xs ${active ? 'bg-emerald-100 text-emerald-600' : 'bg-emerald-500 text-white'} uppercase">${active ? 'Connected' : 'Scan WA Now'}</a></div><div class="bg-slate-900 p-8 rounded-[2rem] text-white shadow-xl"><h3 class="font-black mb-4 uppercase text-[10px] text-emerald-400 italic tracking-widest">API TESTER</h3><form action="/send-message" method="POST" class="space-y-3"><input type="text" name="numbers" placeholder="Nomor Tujuan" class="w-full bg-slate-800 p-3 rounded-xl text-xs border-none outline-none focus:ring-1 focus:ring-emerald-500" required><textarea name="message" rows="3" placeholder="Pesan tes..." class="w-full bg-slate-800 p-3 rounded-xl text-xs border-none outline-none focus:ring-1 focus:ring-emerald-500" required></textarea><input type="text" name="imageUrl" placeholder="URL Gambar (Opsional)" class="w-full bg-slate-800 p-3 rounded-xl text-[10px] border-none outline-none"><button class="w-full bg-emerald-500 text-white py-3 rounded-xl font-black text-[10px] uppercase">Test Send</button></form></div></div><div class="md:col-span-2 bg-white p-8 rounded-[2rem] shadow-sm border"><h3 class="font-black mb-6 uppercase text-xs text-slate-400 italic border-b pb-4">Chatbot Manager</h3><form action="/client/add-bot" method="POST" class="flex gap-2 mb-6"><input type="text" name="keyword" placeholder="Keyword" class="bg-slate-50 p-4 rounded-2xl border-none text-xs w-1/3 outline-none" required><input type="text" name="response" placeholder="Respon..." class="bg-slate-50 p-4 rounded-2xl border-none text-xs flex-1 outline-none" required><button class="bg-slate-900 text-white px-8 rounded-2xl text-xs font-black">ADD</button></form><div class="space-y-2">${bots.map(b => `<div class="p-4 bg-slate-50 rounded-2xl text-xs flex justify-between items-center italic"><span><b>${b.keyword}</b> <i class="fas fa-arrow-right mx-2 text-slate-300"></i> ${b.response}</span><a href="/client/del-bot/${b.id}" class="text-red-400"><i class="fas fa-trash"></i></a></div>`).join('')}</div></div></div>`;
    res.send(layout('Client', content, req.session.user));
});

app.get('/admin/inbox', requireAuth(['admin', 'client']), (req, res) => {
    const files = fs.readdirSync(CHATS_DIR); let grouped = {}; const user = req.session.user;
    files.forEach(f => { const id = f.replace('.json', ''); if (user.role === 'admin' || id === `client_${user.phone}`) try { grouped[id] = JSON.parse(fs.readFileSync(path.join(CHATS_DIR, f), 'utf8')); } catch(e){} });
    const content = `<div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">${Object.keys(grouped).map(id => `<div class="bg-white rounded-[2rem] shadow-sm border flex flex-col h-[500px]"><div class="bg-slate-900 p-5 text-white flex justify-between items-center"><div><p class="text-[8px] font-black text-emerald-400 uppercase">Device</p><h4 class="font-bold text-xs">${id}</h4></div><div class="bg-emerald-500 px-2 py-1 rounded-full text-[8px] font-black">${grouped[id].length} MSG</div></div><div class="p-4 overflow-y-auto flex-1 bg-slate-50 space-y-3 scroll-smooth">${grouped[id].map(m => `<div class="bg-white p-3 rounded-xl shadow-sm border border-slate-100 text-[11px]"><div class="flex justify-between font-black text-[9px] text-emerald-600 mb-1"><span>${m.pushName}</span><span>${new Date(m.timestamp).toLocaleTimeString()}</span></div><p class="italic text-slate-600">"${m.message}"</p></div>`).join('')}</div></div>`).join('') || '<p class="col-span-full text-center py-20 italic text-slate-400">No Messages Found.</p>'}</div>`;
    res.send(layout('Inbox', content, user));
});

app.get('/admin/logs', requireAuth(['admin', 'client']), async (req, res) => {
    const user = req.session.user; let query = 'SELECT * FROM message_logs'; let params = [];
    if (user.role !== 'admin') { query += " WHERE sender_id = ?"; params.push(`client_${user.phone}`); }
    const [logs] = await db.execute(query + ' ORDER BY created_at DESC LIMIT 100', params);
    const content = `<div class="bg-white p-8 rounded-[2rem] shadow-sm overflow-hidden border"><h3 class="font-black mb-6 uppercase text-xs italic border-b pb-4">Message Logs</h3><table class="w-full text-left text-[10px]"><thead class="bg-slate-900 text-slate-400 uppercase font-bold italic"><tr><th class="p-4">Time</th>${user.role === 'admin' ? '<th class="p-4">Sender</th>' : ''}<th class="p-4">To</th><th class="p-4">Status</th></tr></thead><tbody class="divide-y">${logs.map(l => `<tr><td class="p-4 text-slate-400">${new Date(l.created_at).toLocaleString()}</td>${user.role === 'admin' ? `<td class="p-4 font-bold text-slate-700">${l.sender_id}</td>` : ''}<td class="p-4 font-black text-blue-600">${l.recipient}</td><td class="p-4"><span class="px-2 py-1 rounded-full text-[8px] font-black ${l.status === 'SENT' ? 'bg-green-100 text-green-600' : 'bg-red-100 text-red-600'}">${l.status}</span></td></tr>`).join('')}</tbody></table></div>`;
    res.send(layout('Logs', content, user));
});

// ==========================================
// WORKFLOW MANAGEMENT ROUTES (NEW)
// ==========================================
app.get('/admin/workflows', requireAuth(['admin', 'client']), async (req, res) => {
    const userId = req.session.user.role === 'admin' ? 'admin' : `client_${req.session.user.phone}`;
    const [workflows] = await db.execute('SELECT * FROM workflows WHERE user_id = ? ORDER BY created_at DESC', [userId]);

    const content = `
        <div class="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div class="bg-white p-8 rounded-[2rem] shadow-sm border">
                <h3 class="font-black mb-6 uppercase text-xs italic border-b pb-4 text-slate-400">Buat Workflow Baru</h3>
                <form action="/admin/workflows/create" method="POST" class="space-y-4">
                    <input type="text" name="name" placeholder="Nama Workflow" class="w-full bg-slate-50 p-4 rounded-2xl text-xs outline-none focus:ring-2 focus:ring-emerald-500" required>
                    <textarea name="description" rows="2" placeholder="Deskripsi (opsional)" class="w-full bg-slate-50 p-4 rounded-2xl text-xs outline-none focus:ring-2 focus:ring-emerald-500"></textarea>
                    <input type="text" name="trigger_keyword" placeholder="Trigger Keyword (contoh: survey)" class="w-full bg-slate-50 p-4 rounded-2xl text-xs outline-none focus:ring-2 focus:ring-emerald-500" required>
                    <button class="w-full bg-emerald-500 text-white py-4 rounded-2xl font-black text-xs uppercase shadow-lg">Buat Workflow</button>
                </form>
            </div>
            <div class="lg:col-span-2 bg-white p-8 rounded-[2rem] shadow-sm border">
                <h3 class="font-black mb-6 uppercase text-xs italic border-b pb-4 text-slate-400">Daftar Workflow</h3>
                <div class="space-y-4">
                    ${workflows.map(w => `
                        <div class="p-4 bg-slate-50 rounded-2xl border border-slate-100 flex justify-between items-center">
                            <div>
                                <h4 class="font-bold text-sm">${w.name}</h4>
                                <p class="text-[10px] text-slate-400 mt-1">${w.description || 'Tidak ada deskripsi'}</p>
                                <p class="text-[9px] font-mono text-emerald-600 mt-1">Trigger: "${w.trigger_keyword}"</p>
                            </div>
                            <div class="flex gap-2">
                                <span class="px-3 py-1 rounded-full text-[8px] font-black ${w.is_active ? 'bg-green-100 text-green-600' : 'bg-gray-100 text-gray-600'}">${w.is_active ? 'Active' : 'Inactive'}</span>
                                <a href="/admin/workflows/${w.id}/edit" class="px-3 py-1 bg-blue-500 text-white rounded-xl text-[10px] font-black">Edit</a>
                                <a href="/admin/workflows/${w.id}/toggle" class="px-3 py-1 bg-yellow-500 text-white rounded-xl text-[10px] font-black">${w.is_active ? 'Pause' : 'Active'}</a>
                                <a href="/admin/workflows/${w.id}/delete" class="px-3 py-1 bg-red-500 text-white rounded-xl text-[10px] font-black" onclick="return confirm('Hapus workflow ini?')">Delete</a>
                            </div>
                        </div>
                    `).join('') || '<p class="col-span-full text-center py-10 italic text-slate-400">Belum ada workflow.</p>'}
                </div>
            </div>
        </div>
    `;
    res.send(layout('Workflows', content, req.session.user));
});

app.post('/admin/workflows/create', requireAuth(['admin', 'client']), async (req, res) => {
    const userId = req.session.user.role === 'admin' ? 'admin' : `client_${req.session.user.phone}`;
    await db.execute(
        'INSERT INTO workflows (name, description, user_id, trigger_keyword) VALUES (?, ?, ?, ?)',
        [req.body.name, req.body.description, userId, req.body.trigger_keyword.toLowerCase()]
    );
    res.redirect('/admin/workflows');
});

app.get('/admin/workflows/:id/edit', requireAuth(['admin', 'client']), async (req, res) => {
    const userId = req.session.user.role === 'admin' ? 'admin' : `client_${req.session.user.phone}`;
    const [workflows] = await db.execute('SELECT * FROM workflows WHERE id = ? AND user_id = ?', [req.params.id, userId]);
    if (workflows.length === 0) return res.redirect('/admin/workflows');

    const workflow = workflows[0];
    const [steps] = await db.execute('SELECT * FROM workflow_steps WHERE workflow_id = ? ORDER BY step_order ASC', [workflow.id]);

    const content = `
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div class="bg-white p-8 rounded-[2rem] shadow-sm border">
                <h3 class="font-black mb-4 uppercase text-xs italic border-b pb-4 text-slate-400">Edit Workflow: ${workflow.name}</h3>
                <div class="space-y-4">
                    <div><label class="text-[10px] font-bold text-slate-400 uppercase">Nama</label><p class="text-sm">${workflow.name}</p></div>
                    <div><label class="text-[10px] font-bold text-slate-400 uppercase">Trigger Keyword</label><p class="text-sm">${workflow.trigger_keyword}</p></div>
                    <div><label class="text-[10px] font-bold text-slate-400 uppercase">Status</label><p class="text-sm">${workflow.is_active ? 'Active' : 'Inactive'}</p></div>
                </div>
            </div>
            <div class="bg-white p-8 rounded-[2rem] shadow-sm border">
                <h3 class="font-black mb-4 uppercase text-xs italic border-b pb-4 text-slate-400">Tambah Step Baru</h3>
                <form action="/admin/workflows/${workflow.id}/steps/create" method="POST" class="space-y-4">
                    <input type="number" name="step_order" placeholder="Urutan Step" class="w-full bg-slate-50 p-4 rounded-2xl text-xs outline-none focus:ring-2 focus:ring-emerald-500" required>
                    <select name="step_type" class="w-full bg-slate-50 p-4 rounded-2xl text-xs outline-none focus:ring-2 focus:ring-emerald-500" required>
                        <option value="message">Message</option>
                        <option value="question">Question</option>
                        <option value="menu">Menu</option>
                        <option value="condition">Condition</option>
                        <option value="action">Action</option>
                    </select>
                    <textarea name="content" rows="3" placeholder="Isi Message / Pertanyaan / Kondisi" class="w-full bg-slate-50 p-4 rounded-2xl text-xs outline-none focus:ring-2 focus:ring-emerald-500" required></textarea>
                    <input type="number" name="next_step_id" placeholder="ID Next Step (opsional)" class="w-full bg-slate-50 p-4 rounded-2xl text-xs outline-none focus:ring-2 focus:ring-emerald-500">
                    <textarea name="options" rows="2" placeholder="Options JSON (untuk menu/action) - Contoh: [{\"key\":\"1\",\"label\":\"Ya\",\"next_step_id\":2}]" class="w-full bg-slate-50 p-4 rounded-2xl text-xs outline-none focus:ring-2 focus:ring-emerald-500 font-mono text-[9px]"></textarea>
                    <div class="grid grid-cols-2 gap-4">
                        <input type="text" name="condition_variable" placeholder="Variable Kondisi" class="w-full bg-slate-50 p-4 rounded-2xl text-xs outline-none focus:ring-2 focus:ring-emerald-500">
                        <input type="text" name="condition_value" placeholder="Nilai Kondisi" class="w-full bg-slate-50 p-4 rounded-2xl text-xs outline-none focus:ring-2 focus:ring-emerald-500">
                    </div>
                    <button class="w-full bg-emerald-500 text-white py-4 rounded-2xl font-black text-xs uppercase shadow-lg">Tambah Step</button>
                </form>
            </div>
            <div class="lg:col-span-2 bg-white p-8 rounded-[2rem] shadow-sm border">
                <h3 class="font-black mb-4 uppercase text-xs italic border-b pb-4 text-slate-400">Daftar Steps</h3>
                <div class="space-y-2">
                    ${steps.map(s => `
                        <div class="p-4 bg-slate-50 rounded-2xl border border-slate-100 flex justify-between items-center">
                            <div class="flex items-center gap-4">
                                <span class="px-2 py-1 bg-emerald-500 text-white rounded-lg text-[10px] font-black">${s.step_order}</span>
                                <div>
                                    <span class="px-2 py-1 rounded-lg text-[8px] font-black uppercase ${
                                        s.step_type === 'message' ? 'bg-blue-100 text-blue-600' :
                                        s.step_type === 'question' ? 'bg-purple-100 text-purple-600' :
                                        s.step_type === 'menu' ? 'bg-green-100 text-green-600' :
                                        s.step_type === 'condition' ? 'bg-yellow-100 text-yellow-600' :
                                        'bg-red-100 text-red-600'
                                    }">${s.step_type}</span>
                                    <p class="text-xs mt-1 italic">${s.content.substring(0, 60)}${s.content.length > 60 ? '...' : ''}</p>
                                </div>
                            </div>
                            <a href="/admin/workflows/${workflow.id}/steps/${s.id}/delete" class="px-3 py-1 bg-red-500 text-white rounded-xl text-[10px] font-black" onclick="return confirm('Hapus step ini?')">Delete</a>
                        </div>
                    `).join('') || '<p class="text-center py-10 italic text-slate-400">Belum ada steps.</p>'}
                </div>
            </div>
        </div>
        <div class="mt-6">
            <a href="/admin/workflows" class="block text-center p-4 bg-slate-900 text-white rounded-2xl text-xs font-black uppercase">Kembali ke Daftar Workflow</a>
        </div>
    `;
    res.send(layout('Edit Workflow', content, req.session.user));
});

app.post('/admin/workflows/:id/steps/create', requireAuth(['admin', 'client']), async (req, res) => {
    const userId = req.session.user.role === 'admin' ? 'admin' : `client_${req.session.user.phone}`;
    const [workflows] = await db.execute('SELECT * FROM workflows WHERE id = ? AND user_id = ?', [req.params.id, userId]);
    if (workflows.length === 0) return res.redirect('/admin/workflows');

    await db.execute(
        `INSERT INTO workflow_steps (workflow_id, step_order, step_type, content, next_step_id, options, condition_variable, condition_value)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            req.params.id,
            req.body.step_order,
            req.body.step_type,
            req.body.content,
            req.body.next_step_id || null,
            req.body.options || null,
            req.body.condition_variable || null,
            req.body.condition_value || null
        ]
    );
    res.redirect(`/admin/workflows/${req.params.id}/edit`);
});

app.get('/admin/workflows/:id/steps/:stepId/delete', requireAuth(['admin', 'client']), async (req, res) => {
    const userId = req.session.user.role === 'admin' ? 'admin' : `client_${req.session.user.phone}`;
    const [workflows] = await db.execute('SELECT * FROM workflows WHERE id = ? AND user_id = ?', [req.params.id, userId]);
    if (workflows.length === 0) return res.redirect('/admin/workflows');

    await db.execute('DELETE FROM workflow_steps WHERE id = ?', [req.params.stepId]);
    res.redirect(`/admin/workflows/${req.params.id}/edit`);
});

app.get('/admin/workflows/:id/toggle', requireAuth(['admin', 'client']), async (req, res) => {
    const userId = req.session.user.role === 'admin' ? 'admin' : `client_${req.session.user.phone}`;
    const [workflows] = await db.execute('SELECT * FROM workflows WHERE id = ? AND user_id = ?', [req.params.id, userId]);
    if (workflows.length === 0) return res.redirect('/admin/workflows');

    await db.execute('UPDATE workflows SET is_active = NOT is_active WHERE id = ?', [req.params.id]);
    res.redirect('/admin/workflows');
});

app.get('/admin/workflows/:id/delete', requireAuth(['admin', 'client']), async (req, res) => {
    const userId = req.session.user.role === 'admin' ? 'admin' : `client_${req.session.user.phone}`;
    await db.execute('DELETE FROM workflows WHERE id = ? AND user_id = ?', [req.params.id, userId]);
    res.redirect('/admin/workflows');
});

app.get('/admin/workflows/:id/logs', requireAuth(['admin', 'client']), async (req, res) => {
    const userId = req.session.user.role === 'admin' ? 'admin' : `client_${req.session.user.phone}`;
    const [workflows] = await db.execute('SELECT * FROM workflows WHERE id = ? AND user_id = ?', [req.params.id, userId]);
    if (workflows.length === 0) return res.redirect('/admin/workflows');

    const [logs] = await db.execute(
        'SELECT * FROM workflow_logs WHERE workflow_id = ? ORDER BY created_at DESC LIMIT 50',
        [req.params.id]
    );

    const content = `
        <div class="bg-white p-8 rounded-[2rem] shadow-sm border">
            <h3 class="font-black mb-6 uppercase text-xs italic border-b pb-4 text-slate-400">Workflow Logs: ${workflows[0].name}</h3>
            <div class="space-y-2 max-h-96 overflow-y-auto">
                ${logs.map(l => `
                    <div class="p-4 bg-slate-50 rounded-2xl border border-slate-100">
                        <div class="flex justify-between mb-2">
                            <span class="text-[10px] font-black text-slate-400">${new Date(l.created_at).toLocaleString()}</span>
                            <span class="px-2 py-1 rounded-full text-[8px] font-black ${l.status === 'success' ? 'bg-green-100 text-green-600' : 'bg-red-100 text-red-600'}">${l.status}</span>
                        </div>
                        <div class="grid grid-cols-2 gap-2 text-[10px]">
                            <div><span class="font-bold text-slate-400">User:</span> ${l.user_id}</div>
                            <div><span class="font-bold text-slate-400">Action:</span> ${l.action}</div>
                            ${l.input_value ? `<div><span class="font-bold text-slate-400">Input:</span> ${l.input_value.substring(0, 50)}</div>` : ''}
                            ${l.response ? `<div><span class="font-bold text-slate-400">Response:</span> ${l.response.substring(0, 50)}</div>` : ''}
                        </div>
                    </div>
                `).join('') || '<p class="text-center py-10 italic text-slate-400">Belum ada logs.</p>'}
            </div>
            <div class="mt-6">
                <a href="/admin/workflows/${req.params.id}/edit" class="block text-center p-4 bg-slate-900 text-white rounded-2xl text-xs font-black uppercase">Kembali ke Edit Workflow</a>
            </div>
        </div>
    `;
    res.send(layout('Workflow Logs', content, req.session.user));
});

app.post('/client/add-bot', requireAuth(['client']), async (req, res) => { await db.execute('INSERT INTO auto_replies (user_id, keyword, response) VALUES (?, ?, ?)', [`client_${req.session.user.phone}`, req.body.keyword.toLowerCase(), req.body.response]); res.redirect('/client'); });
app.get('/client/del-bot/:id', requireAuth(['client']), async (req, res) => { await db.execute('DELETE FROM auto_replies WHERE id = ? AND user_id = ?', [req.params.id, `client_${req.session.user.phone}`]); res.redirect('/client'); });
app.get('/scan/:id', requireAuth(['admin', 'client']), (req, res) => { res.send(layout('Scan QR', `<div class="max-w-sm mx-auto bg-white p-10 rounded-[3rem] text-center shadow-xl"><h3 class="font-black mb-6 uppercase tracking-widest text-xs">Connect WhatsApp</h3><div id="qr-area" class="bg-slate-50 p-4 rounded-3xl border-2 border-dashed mb-4 flex items-center justify-center min-h-[250px]">Waiting for QR...</div><script>setInterval(() => { fetch('/session/qr/${req.params.id}').then(r=>r.json()).then(d=>{ if(d.status == 'success') document.getElementById('qr-area').innerHTML = '<img src="'+d.qr+'" class="mx-auto w-full rounded-2xl shadow-lg">'; if(d.status == 'connected') location.href = '${req.session.user.role === 'admin' ? '/' : '/client'}'; }); }, 3000);</script></div>`, req.session.user)); });
app.get('/session/qr/:id', (req, res) => { if (!sessions.has(req.params.id)) createSession(req.params.id); const s = sessions.get(req.params.id); if (s?.user) return res.json({ status: 'connected' }); if (qrCodes.has(req.params.id)) return res.json({ status: 'success', qr: qrCodes.get(req.params.id) }); res.json({ status: 'waiting' }); });
app.get('/logout', (req, res) => { req.session.destroy(); res.redirect('/login'); });

/* =========================
   SERVER START
========================= */
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
