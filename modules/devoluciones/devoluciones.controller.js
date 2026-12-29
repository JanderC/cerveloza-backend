const pool = require('../../config/db');
const { convertirAUSD, redondear } = require('../../utils/conversionMoneda');

// Devoluciones de mercancía sobre una venta ya registrada.
// - La venta original no se toca: la devolución queda como un registro aparte que la referencia.
// - Lo devuelto vuelve al inventario (salvo que venga dañado).
// - El dinero se reintegra de una de dos formas:
//     'deuda'    → si la venta fue fiada, se descuenta de lo que debe el cliente (empezando por esa venta).
//     'efectivo' → sale dinero de la caja abierta como un egreso.

let tablasListas = null;

// Crea las tablas la primera vez (idempotente): así el despliegue no necesita un paso manual
function asegurarTablas(db = pool) {
  if (!tablasListas) {
    tablasListas = db.query(`
      CREATE TABLE IF NOT EXISTS devoluciones (
        id SERIAL PRIMARY KEY,
        numero VARCHAR(20) UNIQUE NOT NULL,
        venta_id INTEGER NOT NULL REFERENCES ventas(id),
        cliente_id INTEGER REFERENCES clientes(id),
        usuario_id INTEGER NOT NULL REFERENCES usuarios(id),
        fecha TIMESTAMP NOT NULL DEFAULT NOW(),
        moneda moneda_tipo NOT NULL,
        monto NUMERIC(14, 2) NOT NULL,
        monto_usd NUMERIC(14, 2) NOT NULL,
        forma_reintegro VARCHAR(20) NOT NULL CHECK (forma_reintegro IN ('deuda', 'efectivo')),
        sesion_caja_id INTEGER REFERENCES sesiones_caja(id),
        movimiento_cuenta_id INTEGER REFERENCES movimientos_cuenta(id),
        movimiento_caja_id INTEGER REFERENCES movimientos_caja(id),
        motivo TEXT
      );
      CREATE TABLE IF NOT EXISTS detalle_devolucion (
        id SERIAL PRIMARY KEY,
        devolucion_id INTEGER NOT NULL REFERENCES devoluciones(id) ON DELETE CASCADE,
        detalle_venta_id INTEGER NOT NULL REFERENCES detalle_venta(id),
        producto_id INTEGER NOT NULL REFERENCES productos(id),
        cantidad INTEGER NOT NULL CHECK (cantidad > 0),
        precio_unitario NUMERIC(14, 4) NOT NULL,
        subtotal NUMERIC(14, 2) NOT NULL,
        regresa_inventario BOOLEAN NOT NULL DEFAULT TRUE
      );
      CREATE INDEX IF NOT EXISTS idx_devoluciones_venta ON devoluciones(venta_id);
      CREATE INDEX IF NOT EXISTS idx_detalle_devolucion_detalle ON detalle_devolucion(detalle_venta_id);
    `).catch((error) => {
      tablasListas = null;
      throw error;
    });
  }
  return tablasListas;
}

// Venta con sus productos, cuánto ya se devolvió de cada uno y la deuda del cliente
async function cargarVentaParaDevolucion(db, ventaId) {
  const ventaResultado = await db.query(
    `SELECT v.*, c.nombre AS cliente_nombre, u.nombre AS usuario_nombre
     FROM ventas v
     LEFT JOIN clientes c ON c.id = v.cliente_id
     LEFT JOIN usuarios u ON u.id = v.usuario_id
     WHERE v.id = $1`,
    [ventaId]
  );
  if (ventaResultado.rows.length === 0) return null;
  const venta = ventaResultado.rows[0];

  const detalles = await db.query(
    `SELECT dv.id, dv.producto_id, dv.cantidad, dv.precio_unitario_original, dv.subtotal_original, dv.moneda_original,
            p.nombre, p.codigo, p.stock,
            COALESCE((SELECT SUM(dd.cantidad) FROM detalle_devolucion dd WHERE dd.detalle_venta_id = dv.id), 0)::int AS cantidad_devuelta
     FROM detalle_venta dv
     JOIN productos p ON p.id = dv.producto_id
     WHERE dv.venta_id = $1
     ORDER BY dv.id`,
    [ventaId]
  );

  const moneda = detalles.rows[0]?.moneda_original || 'USD';
  const total = redondear(detalles.rows.reduce((acc, d) => acc + Number(d.subtotal_original), 0), 2);

  const cargo = (await db.query(`SELECT * FROM movimientos_cuenta WHERE venta_id = $1 AND tipo = 'cargo' LIMIT 1`, [ventaId])).rows[0] || null;

  let saldoCliente = 0;
  if (venta.cliente_id) {
    const saldo = await db.query(
      `SELECT COALESCE(SUM(CASE WHEN tipo = 'cargo' THEN monto ELSE -monto END), 0) AS saldo
       FROM movimientos_cuenta WHERE cliente_id = $1 AND moneda = $2`,
      [venta.cliente_id, moneda]
    );
    saldoCliente = redondear(Number(saldo.rows[0].saldo), 2);
  }

  const pagos = await db.query(
    `SELECT pv.moneda, pv.monto, mp.nombre AS metodo_nombre
     FROM pagos_venta pv JOIN metodos_pago mp ON mp.id = pv.metodo_pago_id WHERE pv.venta_id = $1`,
    [ventaId]
  );

  const devoluciones = await db.query(
    `SELECT id, numero, fecha, monto, moneda, forma_reintegro FROM devoluciones WHERE venta_id = $1 ORDER BY fecha DESC`,
    [ventaId]
  );

  return {
    venta,
    moneda,
    total,
    detalles: detalles.rows,
    pagos: pagos.rows,
    fiado: cargo ? { id: cargo.id, monto: Number(cargo.monto), pendiente: Number(cargo.saldo_pendiente_original || 0) } : null,
    saldo_cliente: saldoCliente,
    devoluciones: devoluciones.rows
  };
}

// GET /devoluciones/buscar-venta?q=  → por número de venta o nombre del cliente
async function buscarVentas(req, res) {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json([]);
  try {
    await asegurarTablas();
    const resultado = await pool.query(
      `SELECT v.id, v.numero_venta, v.fecha, v.estado, c.nombre AS cliente_nombre,
              (SELECT SUM(dv.subtotal_original) FROM detalle_venta dv WHERE dv.venta_id = v.id) AS total,
              (SELECT MIN(dv.moneda_original) FROM detalle_venta dv WHERE dv.venta_id = v.id) AS moneda,
              (SELECT string_agg(dv.cantidad || '× ' || p.nombre, ', ' ORDER BY dv.id)
                 FROM detalle_venta dv JOIN productos p ON p.id = dv.producto_id WHERE dv.venta_id = v.id) AS resumen,
              (SELECT COUNT(*) FROM devoluciones d WHERE d.venta_id = v.id)::int AS devoluciones
       FROM ventas v
       LEFT JOIN clientes c ON c.id = v.cliente_id
       WHERE v.estado <> 'anulada'
         AND (v.numero_venta ILIKE $1 OR c.nombre ILIKE $2 OR EXISTS (
               SELECT 1 FROM detalle_venta dv JOIN productos p ON p.id = dv.producto_id
               WHERE dv.venta_id = v.id AND p.nombre ILIKE $2))
       ORDER BY v.fecha DESC
       LIMIT 20`,
      [`%${q}%`, `%${q}%`]
    );
    res.json(resultado.rows);
  } catch (error) {
    res.status(500).json({ message: 'Error al buscar ventas', error: error.message });
  }
}

// GET /devoluciones/venta/:id
async function obtenerVenta(req, res) {
  try {
    await asegurarTablas();
    const datos = await cargarVentaParaDevolucion(pool, req.params.id);
    if (!datos) return res.status(404).json({ message: 'Venta no encontrada' });
    res.json(datos);
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener la venta', error: error.message });
  }
}

// Núcleo de la devolución, dentro de una transacción abierta por quien llama
async function registrarDevolucionEnTransaccion(client, { venta_id, items, forma_reintegro, sesion_caja_id, motivo }, usuarioId) {
  if (!venta_id || !Array.isArray(items) || items.length === 0) throw new Error('Elige qué productos se devuelven');
  if (!['deuda', 'efectivo'].includes(forma_reintegro)) throw new Error('Forma de reintegro inválida');

  // Bloquea la venta para que dos devoluciones simultáneas no pasen de lo vendido
  const bloqueo = await client.query('SELECT id, estado, cliente_id FROM ventas WHERE id = $1 FOR UPDATE', [venta_id]);
  if (bloqueo.rows.length === 0) throw new Error('Venta no encontrada');
  if (bloqueo.rows[0].estado === 'anulada') throw new Error('La venta está anulada');

  const datos = await cargarVentaParaDevolucion(client, venta_id);
  const { venta, moneda } = datos;
  const detallesPorId = Object.fromEntries(datos.detalles.map((d) => [d.id, d]));

  const lineas = [];
  for (const item of items) {
    const cantidad = Number(item.cantidad);
    if (!cantidad) continue;
    const detalle = detallesPorId[item.detalle_venta_id];
    if (!detalle) throw new Error('Un producto no pertenece a esta venta');
    if (!Number.isInteger(cantidad) || cantidad < 0) throw new Error(`Cantidad inválida para "${detalle.nombre}"`);
    const disponible = detalle.cantidad - detalle.cantidad_devuelta;
    if (cantidad > disponible) {
      throw new Error(`De "${detalle.nombre}" solo se pueden devolver ${disponible} (vendidos ${detalle.cantidad}, ya devueltos ${detalle.cantidad_devuelta})`);
    }
    const precio = Number(detalle.precio_unitario_original);
    lineas.push({ detalle, cantidad, precio, subtotal: redondear(precio * cantidad, 2), regresa: item.regresa_inventario !== false });
  }
  if (lineas.length === 0) throw new Error('Elige al menos un producto para devolver');

  const monto = redondear(lineas.reduce((acc, l) => acc + l.subtotal, 0), 2);

  const tasa = (await client.query('SELECT * FROM tasas_cambio ORDER BY fecha DESC, created_at DESC LIMIT 1')).rows[0];
  if (!tasa) throw new Error('No hay tasa de cambio registrada');
  const montoUsd = redondear(convertirAUSD(monto, moneda, tasa), 2);

  const id = Number((await client.query(`SELECT nextval(pg_get_serial_sequence('devoluciones', 'id')) AS id`)).rows[0].id);
  const numero = `DEV-${String(id).padStart(5, '0')}`;
  const concepto = `Devolución ${numero} · ${venta.numero_venta}`;

  let movimientoCuentaId = null;
  let movimientoCajaId = null;
  let sesionId = null;

  if (forma_reintegro === 'deuda') {
    if (!venta.cliente_id) throw new Error('La venta no tiene cliente: devuelve el dinero en efectivo');
    if (monto > datos.saldo_cliente + 0.01) {
      throw new Error(`${venta.cliente_nombre} solo debe ${datos.saldo_cliente} ${moneda}; la devolución es de ${monto}. Devuélvelo en efectivo.`);
    }
    const abono = await client.query(
      `INSERT INTO movimientos_cuenta (cliente_id, tipo, moneda, monto, monto_usd, metodo_pago_id, sesion_caja_id, nota, usuario_id)
       VALUES ($1, 'abono', $2, $3, $4, NULL, NULL, $5, $6) RETURNING id`,
      [venta.cliente_id, moneda, monto, montoUsd, `${concepto} (no es dinero recibido)`, usuarioId]
    );
    movimientoCuentaId = abono.rows[0].id;

    // Primero descuenta de la venta devuelta; lo que sobre, de las deudas más viejas
    const cargos = await client.query(
      `SELECT * FROM movimientos_cuenta
       WHERE cliente_id = $1 AND tipo = 'cargo' AND moneda = $2 AND saldo_pendiente_original > 0.01
       ORDER BY (venta_id = $3) DESC, fecha ASC
       FOR UPDATE`,
      [venta.cliente_id, moneda, venta_id]
    );
    let restante = monto;
    for (const cargo of cargos.rows) {
      if (restante <= 0.01) break;
      const aplicar = redondear(Math.min(restante, Number(cargo.saldo_pendiente_original)), 2);
      const nuevo = redondear(Number(cargo.saldo_pendiente_original) - aplicar, 2);
      await client.query('UPDATE movimientos_cuenta SET saldo_pendiente_original = $1 WHERE id = $2', [nuevo, cargo.id]);
      restante = redondear(restante - aplicar, 2);
      if (nuevo <= 0.01 && cargo.venta_id) {
        await client.query(`UPDATE ventas SET estado = 'completada' WHERE id = $1 AND estado = 'fiado'`, [cargo.venta_id]);
      }
    }
  } else {
    const sesion = await client.query(`SELECT id FROM sesiones_caja WHERE id = $1 AND estado = 'abierta'`, [sesion_caja_id || 0]);
    if (sesion.rows.length === 0) throw new Error('Para devolver en efectivo tiene que haber una caja abierta');
    sesionId = sesion.rows[0].id;
    const egreso = await client.query(
      `INSERT INTO movimientos_caja (sesion_caja_id, tipo, concepto, moneda, monto, monto_usd, usuario_id)
       VALUES ($1, 'egreso', $2, $3, $4, $5, $6) RETURNING id`,
      [sesionId, concepto, moneda, monto, montoUsd, usuarioId]
    );
    movimientoCajaId = egreso.rows[0].id;
  }

  await client.query(
    `INSERT INTO devoluciones (id, numero, venta_id, cliente_id, usuario_id, moneda, monto, monto_usd, forma_reintegro,
                               sesion_caja_id, movimiento_cuenta_id, movimiento_caja_id, motivo)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [id, numero, venta_id, venta.cliente_id, usuarioId, moneda, monto, montoUsd, forma_reintegro,
     sesionId, movimientoCuentaId, movimientoCajaId, motivo ? String(motivo).trim() || null : null]
  );

  for (const l of lineas) {
    await client.query(
      `INSERT INTO detalle_devolucion (devolucion_id, detalle_venta_id, producto_id, cantidad, precio_unitario, subtotal, regresa_inventario)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, l.detalle.id, l.detalle.producto_id, l.cantidad, l.precio, l.subtotal, l.regresa]
    );
    if (l.regresa) {
      await client.query('UPDATE productos SET stock = stock + $1 WHERE id = $2', [l.cantidad, l.detalle.producto_id]);
    }
  }

  return { id, numero, monto, moneda, forma_reintegro };
}

// POST /devoluciones
async function crearDevolucion(req, res) {
  const client = await pool.connect();
  try {
    await asegurarTablas();
    await client.query('BEGIN');
    const resultado = await registrarDevolucionEnTransaccion(client, req.body, req.usuario.id);
    await client.query('COMMIT');
    res.status(201).json(resultado);
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(400).json({ message: error.message });
  } finally {
    client.release();
  }
}

// GET /devoluciones?desde=YYYY-MM-DD&hasta=YYYY-MM-DD
async function listarDevoluciones(req, res) {
  const { desde, hasta } = req.query;
  try {
    await asegurarTablas();
    const condiciones = [];
    const params = [];
    if (desde) { params.push(desde); condiciones.push(`d.fecha >= $${params.length}::date`); }
    if (hasta) { params.push(hasta); condiciones.push(`d.fecha < $${params.length}::date + 1`); }
    const resultado = await pool.query(
      `SELECT d.*, v.numero_venta, c.nombre AS cliente_nombre, u.nombre AS usuario_nombre,
              COALESCE(json_agg(json_build_object(
                'producto', p.nombre, 'cantidad', dd.cantidad, 'subtotal', dd.subtotal, 'regresa_inventario', dd.regresa_inventario
              ) ORDER BY dd.id) FILTER (WHERE dd.id IS NOT NULL), '[]') AS productos
       FROM devoluciones d
       JOIN ventas v ON v.id = d.venta_id
       LEFT JOIN clientes c ON c.id = d.cliente_id
       LEFT JOIN usuarios u ON u.id = d.usuario_id
       LEFT JOIN detalle_devolucion dd ON dd.devolucion_id = d.id
       LEFT JOIN productos p ON p.id = dd.producto_id
       ${condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : ''}
       GROUP BY d.id, v.numero_venta, c.nombre, u.nombre
       ORDER BY d.fecha DESC
       LIMIT 300`,
      params
    );
    res.json(resultado.rows);
  } catch (error) {
    res.status(500).json({ message: 'Error al listar devoluciones', error: error.message });
  }
}

module.exports = {
  asegurarTablas,
  registrarDevolucionEnTransaccion,
  buscarVentas,
  obtenerVenta,
  crearDevolucion,
  listarDevoluciones
};
