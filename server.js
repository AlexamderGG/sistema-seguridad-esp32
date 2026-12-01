require('dotenv').config();
const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const APP_PIN = process.env.APP_PIN || '1234';
const ESP_API_KEY = process.env.ESP_API_KEY || 'clave_esp32_segura';

let systemState = {
  zonas: {
    sala: true,
    cochera: true,
    patio: true
  },
  modoSilencio: false,
  duracionSirenaSeg: 15,
  horario: {
    activo: false,
    horaEncendido: '22:00', // Hora en que el sistema se activa automáticamente
    horaApagado: '06:30'    // Hora en que el sistema se desactiva automáticamente
  },
  sistemaEnHorarioActivo: true,
  sirenaActiva: false,
  comandoPendiente: null,
  configVersion: 1,
  ultimoLatidoEsp32: null,
  historial: []
};

const expoPushTokens = new Set();
const ultimoEnvioPushPorZona = { sala: 0, cochera: 0, patio: 0 };
const COOLDOWN_PUSH_MS = 25000;

function verificarPinApp(req, res, next) {
  const pin = req.headers['x-pin'] || req.body?.pin;
  if (pin !== APP_PIN) {
    return res.status(401).json({ ok: false, error: 'PIN incorrecto' });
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
  if (pin === APP_PIN) {
    return res.json({ ok: true, message: 'Acceso concedido' });
  }
  return res.status(401).json({ ok: false, error: 'PIN incorrecto' });
});

app.post('/api/push-token', verificarPinApp, (req, res) => {
  const { token } = req.body;
  if (token && token.startsWith('ExponentPushToken')) {
    expoPushTokens.add(token);
    return res.json({ ok: true, totalTokens: expoPushTokens.size });
  }
  return res.status(400).json({ ok: false, error: 'Token Expo inválido' });
});

app.get('/api/state', verificarPinApp, (req, res) => {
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

app.post('/api/config', verificarPinApp, (req, res) => {
  const { zonas, modoSilencio, duracionSirenaSeg, horario, comando } = req.body;

  if (zonas) {
    systemState.zonas = { ...systemState.zonas, ...zonas };
  }
  if (typeof modoSilencio === 'boolean') {
    systemState.modoSilencio = modoSilencio;
  }
  if (typeof duracionSirenaSeg === 'number' && duracionSirenaSeg >= 3 && duracionSirenaSeg <= 180) {
    systemState.duracionSirenaSeg = duracionSirenaSeg;
  }
  if (horario && typeof horario === 'object') {
    if (typeof horario.activo === 'boolean') {
      systemState.horario.activo = horario.activo;
    }
    const regexHora = /^([01]\d|2[0-3]):([0-5]\d)$/;
    if (typeof horario.horaEncendido === 'string' && regexHora.test(horario.horaEncendido)) {
      systemState.horario.horaEncendido = horario.horaEncendido;
    }
    if (typeof horario.horaApagado === 'string' && regexHora.test(horario.horaApagado)) {
      systemState.horario.horaApagado = horario.horaApagado;
    }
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

// --- RUTAS PARA EL ESP32 CENTRAL ---
app.post('/api/esp32/sync', verificarEsp32, (req, res) => {
  const {
    sirenaActiva,
    sistemaEnHorarioActivo,
    zonasNvs,
    modoSilencioNvs,
    duracionSirenaNvs,
    horarioNvs,
    inicializando
  } = req.body;

  systemState.ultimoLatidoEsp32 = Date.now();

  // Recuperar configuración guardada en NVS si el ESP32 reinició
  if (inicializando && zonasNvs) {
    systemState.zonas = zonasNvs;
    if (typeof modoSilencioNvs === 'boolean') systemState.modoSilencio = modoSilencioNvs;
    if (typeof duracionSirenaNvs === 'number') systemState.duracionSirenaSeg = duracionSirenaNvs;
    if (horarioNvs) systemState.horario = { ...systemState.horario, ...horarioNvs };
  }

  if (typeof sirenaActiva === 'boolean') {
    systemState.sirenaActiva = sirenaActiva;
  }
  if (typeof sistemaEnHorarioActivo === 'boolean') {
    systemState.sistemaEnHorarioActivo = sistemaEnHorarioActivo;
  }

  const respuesta = {
    ok: true,
    configVersion: systemState.configVersion,
    zonas: systemState.zonas,
    modoSilencio: systemState.modoSilencio,
    duracionSirenaSeg: systemState.duracionSirenaSeg,
    horario: systemState.horario,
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
    sensor === 'radar' ? 'Presencia humana detectada' : 'Vibración / golpe detectado';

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
    const estadoSirenaTexto = sirenaDisparada ? '🔊 Sirena activada' : '🔕 Modo silencio';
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