require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const APP_PIN = process.env.APP_PIN || '1234';
const ESP_API_KEY = process.env.ESP_API_KEY || 'clave_esp32_segura';
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutos exactos

const activeSessions = new Map();

let systemState = {
  zonas: {
    sala: true,
    cochera: true,
    patio: true
  },
  modoSilencio: false,
  sirenaEnPresencia: false,
  duracionSirenaSeg: 1,
  horarios: {
    sala: { activo: false, horaEncendido: '22:00', horaApagado: '06:30' },
    cochera: { activo: true, horaEncendido: '22:00', horaApagado: '06:30' },
    patio: { activo: false, horaEncendido: '23:00', horaApagado: '06:00' }
  },
  horariosActivosAhora: {
    sala: true,
    cochera: true,
    patio: true
  },
  sirenaActiva: false,
  comandoPendiente: null,
  configVersion: 1,
  ultimoLatidoEsp32: null,
  historial: []
};

const expoPushTokens = new Set();
const ultimoEnvioPushPorZona = { sala: 0, cochera: 0, patio: 0 };
const COOLDOWN_PUSH_MS = 14000;

function verificarSesionApp(req, res, next) {
  const token = req.headers['x-session-token'];
  if (!token || !activeSessions.has(token)) {
    return res.status(401).json({ ok: false, error: 'Sesión inválida o expirada' });
  }

  const expiresAt = activeSessions.get(token);
  if (Date.now() > expiresAt) {
    activeSessions.delete(token);
    return res.status(401).json({ ok: false, error: 'Sesión expirada (30 min)' });
  }

  next();
}

function verificarEsp32(req, res, next) {
  const key = req.headers['x-esp-key'];
  if (key !== ESP_API_KEY) {
    return res.status(401).json({ ok: false, error: 'Clave de dispositivo inválida' });
  }
  next();
}

async function enviarNotificacionExpo(titulo, cuerpo, datosExtra = {}) {
  if (expoPushTokens.size === 0) return;

  const mensajes = Array.from(expoPushTokens).map((token) => ({
    to: token,
    sound: 'default',
    priority: 'high',
    channelId: 'alertas-alarma',
    title: titulo,
    body: cuerpo,
    data: datosExtra
  }));

  try {
    await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Accept-encoding': 'gzip, deflate',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(mensajes)
    });
  } catch (err) {
    console.error('Error enviando push a Expo:', err.message);
  }
}

app.get('/health', (req, res) => {
  res.json({ ok: true, status: 'online', timestamp: new Date().toISOString() });
});

app.post('/api/auth/login', (req, res) => {
  const { pin } = req.body;
  if (pin !== APP_PIN) {
    return res.status(401).json({ ok: false, error: 'PIN incorrecto' });
  }

  const ahora = Date.now();
  for (const [t, exp] of activeSessions.entries()) {
    if (ahora > exp) activeSessions.delete(t);
  }

  const token = crypto.randomBytes(24).toString('hex');
  const expiresAt = ahora + SESSION_TTL_MS;
  activeSessions.set(token, expiresAt);

  return res.json({
    ok: true,
    token,
    expiresAt,
    message: 'Sesión iniciada por 30 minutos'
  });
});

app.post('/api/auth/logout', (req, res) => {
  const token = req.headers['x-session-token'];
  if (token) activeSessions.delete(token);
  res.json({ ok: true });
});

app.post('/api/push-token', verificarSesionApp, (req, res) => {
  const { token } = req.body;
  if (token && token.startsWith('ExponentPushToken')) {
    expoPushTokens.add(token);
    return res.json({ ok: true, totalTokens: expoPushTokens.size });
  }
  return res.status(400).json({ ok: false, error: 'Token Expo inválido' });
});

app.get('/api/state', verificarSesionApp, (req, res) => {
  const ahora = Date.now();
  const espOnline =
    systemState.ultimoLatidoEsp32 !== null &&
    ahora - systemState.ultimoLatidoEsp32 < 20000;

  res.json({
    ok: true,
    espOnline,
    state: systemState
  });
});

app.post('/api/config', verificarSesionApp, (req, res) => {
  const {
    zonas,
    modoSilencio,
    sirenaEnPresencia,
    duracionSirenaSeg,
    horarios,
    comando
  } = req.body;

  if (zonas) {
    systemState.zonas = { ...systemState.zonas, ...zonas };
  }
  if (typeof modoSilencio === 'boolean') {
    systemState.modoSilencio = modoSilencio;
  }
  if (typeof sirenaEnPresencia === 'boolean') {
    systemState.sirenaEnPresencia = sirenaEnPresencia;
  }
  if (typeof duracionSirenaSeg === 'number' && duracionSirenaSeg >= 0 && duracionSirenaSeg <= 180) {
    systemState.duracionSirenaSeg = duracionSirenaSeg;
  }
  if (horarios && typeof horarios === 'object') {
    const regexHora = /^([01]\d|2[0-3]):([0-5]\d)$/;
    ['sala', 'cochera', 'patio'].forEach((z) => {
      if (horarios[z] && typeof horarios[z] === 'object') {
        if (typeof horarios[z].activo === 'boolean') {
          systemState.horarios[z].activo = horarios[z].activo;
        }
        if (typeof horarios[z].horaEncendido === 'string' && regexHora.test(horarios[z].horaEncendido)) {
          systemState.horarios[z].horaEncendido = horarios[z].horaEncendido;
        }
        if (typeof horarios[z].horaApagado === 'string' && regexHora.test(horarios[z].horaApagado)) {
          systemState.horarios[z].horaApagado = horarios[z].horaApagado;
        }
      }
    });
  }
  if (comando === 'APAGAR_SIRENA' || comando === 'TEST_SIRENA') {
    systemState.comandoPendiente = comando;
    if (comando === 'APAGAR_SIRENA') {
      systemState.sirenaActiva = false;
    }
  }

  systemState.configVersion += 1;
  res.json({ ok: true, state: systemState });
});

app.post('/api/esp32/sync', verificarEsp32, (req, res) => {
  const {
    sirenaActiva,
    horariosActivosAhora,
    zonasNvs,
    modoSilencioNvs,
    sirenaEnPresenciaNvs,
    duracionSirenaNvs,
    horariosNvs,
    inicializando
  } = req.body;

  systemState.ultimoLatidoEsp32 = Date.now();

  if (inicializando && zonasNvs) {
    systemState.zonas = zonasNvs;
    if (typeof modoSilencioNvs === 'boolean') systemState.modoSilencio = modoSilencioNvs;
    if (typeof sirenaEnPresenciaNvs === 'boolean') systemState.sirenaEnPresencia = sirenaEnPresenciaNvs;
    if (typeof duracionSirenaNvs === 'number') systemState.duracionSirenaSeg = duracionSirenaNvs;
    if (horariosNvs && typeof horariosNvs === 'object') {
      ['sala', 'cochera', 'patio'].forEach((z) => {
        if (horariosNvs[z]) {
          systemState.horarios[z] = { ...systemState.horarios[z], ...horariosNvs[z] };
        }
      });
    }
  }

  if (typeof sirenaActiva === 'boolean') {
    systemState.sirenaActiva = sirenaActiva;
  }
  if (horariosActivosAhora && typeof horariosActivosAhora === 'object') {
    systemState.horariosActivosAhora = {
      ...systemState.horariosActivosAhora,
      ...horariosActivosAhora
    };
  }

  const respuesta = {
    ok: true,
    configVersion: systemState.configVersion,
    zonas: systemState.zonas,
    modoSilencio: systemState.modoSilencio,
    sirenaEnPresencia: systemState.sirenaEnPresencia,
    duracionSirenaSeg: systemState.duracionSirenaSeg,
    horarios: systemState.horarios,
    comando: systemState.comandoPendiente
  };

  systemState.comandoPendiente = null;
  res.json(respuesta);
});

app.post('/api/esp32/alert', verificarEsp32, async (req, res) => {
  const { zona, sensor, detalle, sirenaDisparada } = req.body;

  systemState.ultimoLatidoEsp32 = Date.now();
  if (typeof sirenaDisparada === 'boolean') {
    systemState.sirenaActiva = sirenaDisparada;
  }

  const nombresZona = {
    sala: 'Puerta Principal (Sala)',
    cochera: 'Cochera',
    patio: 'Patio'
  };

  const nombreLegible = nombresZona[zona] || zona;
  const descripcionSensor =
    sensor === 'presencia' || sensor === 'radar'
      ? 'Presencia humana detectada'
      : 'Vibración / golpe detectado';

  const evento = {
    id: Date.now().toString(),
    zona,
    nombreZona: nombreLegible,
    sensor,
    detalle: detalle || descripcionSensor,
    sirenaDisparada: Boolean(sirenaDisparada),
    fechaHora: new Date().toLocaleString('es-PE', { timeZone: 'America/Lima' })
  };

  systemState.historial.unshift(evento);
  if (systemState.historial.length > 30) {
    systemState.historial.pop();
  }

  const ahora = Date.now();
  const ultimoEnvio = ultimoEnvioPushPorZona[zona] || 0;

  if (ahora - ultimoEnvio > COOLDOWN_PUSH_MS) {
    ultimoEnvioPushPorZona[zona] = ahora;
    const estadoSirenaTexto = sirenaDisparada ? '🔊 Sirena activada' : '📲 Solo notificación';
    await enviarNotificacionExpo(
      `🚨 Alerta en ${nombreLegible}`,
      `${evento.detalle} • ${estadoSirenaTexto}`,
      evento
    );
  }

  res.json({ ok: true, eventoRegistrado: evento.id });
});

app.listen(PORT, () => {
  console.log(`Servidor de alarma ejecutándose en puerto ${PORT}`);
});