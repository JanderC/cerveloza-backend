const express = require('express');
const router = express.Router();
const verificarToken = require('../../middlewares/auth.middleware');
const verificarRol = require('../../middlewares/roles.middleware');
const { buscarVentas, obtenerVenta, crearDevolucion, listarDevoluciones } = require('./devoluciones.controller');

router.get('/', verificarToken, verificarRol('admin', 'cajero'), listarDevoluciones);
router.get('/buscar-venta', verificarToken, verificarRol('admin', 'cajero'), buscarVentas);
router.get('/venta/:id', verificarToken, verificarRol('admin', 'cajero'), obtenerVenta);
router.post('/', verificarToken, verificarRol('admin', 'cajero'), crearDevolucion);

module.exports = router;
