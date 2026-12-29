const express = require('express');
const cors = require('cors');
require('dotenv').config();
const pool = require('./config/db');
const authRoutes = require('./modules/auth/auth.routes');
const usuariosRoutes = require('./modules/usuarios/usuarios.routes');
const productosRoutes = require('./modules/productos/productos.routes');
const ventasRoutes = require('./modules/ventas/ventas.routes');
const tasasRoutes = require('./modules/tasas/tasas.routes');
const reportesRoutes = require('./modules/reportes/reportes.routes');
const metodosPagoRoutes = require('./modules/metodos-pago/metodos-pago.routes');
const cajaRoutes = require('./modules/caja/caja.routes');
const clientesRoutes = require('./modules/clientes/clientes.routes');
const colaboracionesRoutes = require('./modules/colaboraciones/colaboraciones.routes');
const iniciarCronTasas = require('./utils/cronTasas');

// NOTA: el cron de cierre automático de caja a medianoche fue eliminado.
// Las cajas y los bloques ahora los cierra el usuario cuando lo decide, y solo
// entonces se hace el conteo físico real y el depósito al módulo Financiero.

const app = express();

iniciarCronTasas();

app.use(cors());
app.use(express.json());

// Ruta de prueba para verificar que el servidor y la DB responden
app.get('/api/health', async (req, res) => {
  try {
    const result = await pool.query('SELECT NOW()');
    res.json({ status: 'ok', db_time: result.rows[0].now });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

app.use('/api/metodos-pago', metodosPagoRoutes);
app.use('/api/tasas', tasasRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/usuarios', usuariosRoutes);
app.use('/api/productos', productosRoutes);
app.use('/api/ventas', ventasRoutes);
app.use('/api/reportes', reportesRoutes);
app.use('/api/caja', cajaRoutes);
app.use('/api/clientes', clientesRoutes);
app.use('/api/colaboraciones', colaboracionesRoutes);
app.use('/api/financiero', require('./modules/financiero/financiero.routes'));
app.use('/api/bloques', require('./modules/bloques/bloques.routes'));
app.use('/api/devoluciones', require('./modules/devoluciones/devoluciones.routes'));

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`Servidor corriendo en http://localhost:${PORT}`);
});