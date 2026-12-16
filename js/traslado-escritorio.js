/**
 * Traslado de datos de la PWA de Windows a la aplicación de escritorio.
 *
 * La PWA guarda la explotación en el perfil de Microsoft Edge y la aplicación de
 * escritorio en su propia carpeta: al actualizar desde la Store, la app nueva se
 * abre vacía aunque los datos sigan en Edge. Este módulo tiene dos mitades:
 *  - en escritorio (Tauri) ofrece traer esos datos desde la pantalla inicial;
 *  - en la PWA publicada prepara la copia y recuerda guardarla.
 * En Android no hace nada.
 */
(function () {
  'use strict';

  var PWA_ORIGEN = 'https://sadockdog.github.io';
  var PWA_RUTA = '/livestock-pwa-msix/';
  var CLAVE_COPIA = 'lm_ultima_copia';
  var CLAVE_APLAZADO = 'lm_aviso_copia_aplazado';
  var DIA_MS = 24 * 60 * 60 * 1000;
  var DIAS_AVISO = 14;

  function esEscritorio() {
    return !!(window.__TAURI__ && window.__TAURI__.core);
  }

  function esPwaWindows() {
    return location.origin === PWA_ORIGEN && location.pathname.indexOf(PWA_RUTA) === 0;
  }

  function escapar(texto) {
    return String(texto == null ? '' : texto)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function plural(n, uno, varios) {
    return n + ' ' + (n === 1 ? uno : varios);
  }

  function reciente(clave, dias) {
    try {
      return Date.now() - Number(localStorage.getItem(clave) || 0) < dias * DIA_MS;
    } catch (e) {
      return false;
    }
  }

  function anotar(clave) {
    try { localStorage.setItem(clave, String(Date.now())); } catch (e) {}
  }

  async function resumenLocal() {
    return { fincas: await window.db.getAll('fincas'), animales: await window.db.count('animales') };
  }

  /** Lee la copia sin tocar la base, para que el usuario confirme que es la suya. */
  function leerCopia(texto) {
    var datos;
    try {
      datos = JSON.parse(texto);
    } catch (e) {
      throw new Error('Ese archivo no es una copia de Livestock Manager.');
    }
    if (!datos || !Array.isArray(datos.fincas) || !datos.fincas.length) {
      throw new Error('Esa copia no contiene ninguna finca. Comprueba que es el archivo correcto.');
    }
    return {
      fincas: datos.fincas,
      animales: (datos.animales || []).length,
      fecha: datos._meta && datos._meta.exportadoEn,
      datos: datos,
    };
  }

  /** Almacenes con datos que esta versión no conoce: traerlos a medias los perdería. */
  function incompatibles(datos) {
    return Object.keys(datos).filter(function (almacen) {
      return almacen !== '_meta' && Array.isArray(datos[almacen]) && datos[almacen].length &&
        !window.db.objectStoreNames.contains(almacen);
    });
  }

  /** Almacenes en los que han quedado menos registros que en la copia. */
  async function faltantes(datos) {
    var faltan = [];
    for (var almacen of Object.keys(datos)) {
      if (almacen === '_meta' || !Array.isArray(datos[almacen])) continue;
      var esperados = datos[almacen];
      // Las copias antiguas traen croquis sin imagen, que no se restauran.
      if (almacen === 'croquis_parcelas') esperados = esperados.filter(function (c) { return c && c.blob && c.blob.__binario; });
      if (!window.db.objectStoreNames.contains(almacen)) {
        if (esperados.length) faltan.push(almacen);
      } else if (await window.db.count(almacen) < esperados.length) {
        faltan.push(almacen);
      }
    }
    return faltan;
  }

  // --- Escritorio -------------------------------------------------------------

  function montarOpcion(contenedor) {
    if (!esEscritorio()) return;
    var opciones = contenedor.querySelector('.asistente-opciones');
    if (!opciones || contenedor.querySelector('#btn-trasladar')) return;

    opciones.insertAdjacentHTML('afterbegin',
      '<button class="asistente-opcion" id="btn-trasladar">' +
      '<div class="asistente-icono">' + Icons.importar() + '</div>' +
      '<div class="asistente-info-opcion">' +
      '<div class="asistente-titulo">Traer mis datos de la versión anterior</div>' +
      '<div class="asistente-descripcion">Si ya usabas Livestock Manager en este ordenador, tus datos siguen guardados. Recupéralos en tres pasos</div>' +
      '</div></button>');
    opciones.insertAdjacentHTML('afterend',
      '<div id="asistente-traslado" class="asistente-seccion d-none">' +
      '<h2 class="asistente-titulo-seccion" tabindex="-1">Traer mis datos de la versión anterior</h2>' +
      '<p class="text-gray mb-15">La versión anterior guardaba tus datos en Microsoft Edge. No se han borrado: hay que traerlos una sola vez.</p>' +
      '<ol class="mb-15" style="padding-left:20px;line-height:1.6">' +
      '<li class="mb-15"><strong>Abre la versión anterior.</strong> Se abrirá Microsoft Edge.<br>' +
      '<button type="button" class="btn-carga mt-5" style="color:#141414" id="btn-traslado-abrir">Abrir la versión anterior</button></li>' +
      '<li class="mb-15"><strong>Descarga la copia.</strong> En esa ventana, pulsa «Descargar copia». El archivo quedará en tu carpeta Descargas.</li>' +
      '<li><strong>Elige aquí ese archivo.</strong> Se llama «livestock_backup» seguido de la fecha.<br>' +
      '<input type="file" id="traslado-archivo" accept=".json" class="d-none">' +
      '<button type="button" class="btn-carga mt-5" style="color:#141414" id="btn-traslado-elegir">Elegir la copia</button></li>' +
      '</ol>' +
      '<p id="traslado-estado" role="status" class="mb-15"></p>' +
      '<div class="asistente-botones">' +
      '<button type="button" class="btn-carga" style="color:#141414" id="btn-traslado-traer" disabled>Traer estos datos</button>' +
      '<button type="button" class="btn btn-sm btn-secondary" style="color:#f5f5f5" id="btn-traslado-volver">Volver</button>' +
      '</div></div>');

    var seccion = contenedor.querySelector('#asistente-traslado');
    var estado = contenedor.querySelector('#traslado-estado');
    var archivo = contenedor.querySelector('#traslado-archivo');
    var traer = contenedor.querySelector('#btn-traslado-traer');
    var elegir = contenedor.querySelector('#btn-traslado-elegir');
    var volver = contenedor.querySelector('#btn-traslado-volver');
    var copia = null;
    var importando = false;
    var lectura = 0;

    function alternar(mostrar) {
      opciones.classList.toggle('d-none', mostrar);
      seccion.classList.toggle('d-none', !mostrar);
      if (mostrar) seccion.querySelector('h2').focus();
      else contenedor.querySelector('#btn-trasladar').focus();
    }

    contenedor.querySelector('#btn-trasladar').addEventListener('click', function () { alternar(true); });
    volver.addEventListener('click', function () { alternar(false); });
    elegir.addEventListener('click', function () { archivo.click(); });
    contenedor.querySelector('#btn-traslado-abrir').addEventListener('click', async function () {
      try {
        await window.__TAURI__.core.invoke('abrir_version_anterior');
        estado.textContent = 'Microsoft Edge se está abriendo. Cuando tengas la copia, vuelve aquí.';
      } catch (e) {
        estado.textContent = 'No se pudo abrir Microsoft Edge. Ábrelo tú y entra en ' +
          PWA_ORIGEN.replace('https://', '') + PWA_RUTA + '?trasladar=1';
      }
    });

    // Mientras se importa no se puede cambiar de copia: se comprobaría una distinta de la traída.
    function ocupar(si) {
      importando = si;
      [traer, elegir, archivo, volver].forEach(function (e) { e.disabled = si; });
    }

    archivo.addEventListener('change', async function () {
      if (importando) return;
      var turno = ++lectura;
      var elegido = archivo.files[0];
      copia = null;
      traer.disabled = true;
      if (!elegido) return;
      try {
        var texto = await elegido.text();
        if (turno !== lectura) return; // Se ha elegido otro archivo mientras se leía este.
        copia = leerCopia(texto);
        copia.texto = texto;
        var fecha = copia.fecha ? ' Es del ' + new Date(copia.fecha).toLocaleString('es-ES', { dateStyle: 'long', timeStyle: 'short' }) + '.' : '';
        estado.textContent = 'Copia encontrada: ' + plural(copia.fincas.length, 'finca', 'fincas') + ' (' +
          copia.fincas.map(function (f) { return f.nombre; }).join(', ') + ') y ' +
          plural(copia.animales, 'animal', 'animales') + '.' + fecha;
        traer.disabled = false;
      } catch (e) {
        if (turno === lectura) estado.textContent = e.message;
      }
      // Permite volver a elegir el mismo archivo si se ha corregido.
      archivo.value = '';
    });

    traer.addEventListener('click', async function () {
      if (!copia || importando) return;
      var copiaElegida = copia;
      ocupar(true);
      try {
        // Solo sobre una base sin fincas: nunca se mezcla con trabajo ya hecho aquí.
        if ((await window.db.count('fincas')) > 0) {
          throw new Error('Esta aplicación ya tiene fincas. Para no mezclarlas, usa «Importar Backup» desde el inicio o en Ajustes.');
        }
        // Antes de escribir nada: una restauración parcial dejaría fincas y
        // este asistente ya no permitiría repetirla.
        if (incompatibles(copiaElegida.datos).length) {
          throw new Error('Esta copia se hizo con una versión más reciente. Actualiza la aplicación y vuelve a intentarlo. No se ha cambiado nada.');
        }
        estado.textContent = 'Trayendo tus datos. No cierres la aplicación…';
        var res = await window.Trazabilidad.importarBackupData(window.db, copiaElegida.texto, false);
        var faltan = await faltantes(copiaElegida.datos);
        if (faltan.length) throw new Error('No ha llegado todo (' + faltan.join(', ') + '). Tus datos siguen en la versión anterior: no la borres y escribe a soporte.');
        await window.Fincas.setActiveId(res.fincas[0].id);
        await window.Confirm.alert('Datos recuperados', 'Se han traído ' + plural(copiaElegida.fincas.length, 'finca', 'fincas') + ' y ' +
          plural(copiaElegida.animales, 'animal', 'animales') + '. Guarda el archivo de la copia unos días, por si acaso.');
        location.reload();
      } catch (e) {
        estado.textContent = e.message;
        ocupar(false);
      }
    });
  }

  // --- PWA --------------------------------------------------------------------

  async function descargarCopia() {
    // exportBackup avisa de sus errores pero no los lanza: sin comprobar el
    // resultado se daría por hecha una copia que no existe.
    if ((await window.App.exportBackup()) !== true) throw new Error('Copia no generada');
    anotar(CLAVE_COPIA);
  }

  function ponerDialogo(id, titulo, cuerpo, botones) {
    var previo = document.getElementById(id);
    if (previo) previo.remove();
    var dialogo = document.createElement('dialog');
    dialogo.id = id;
    dialogo.setAttribute('aria-labelledby', id + '-titulo');
    // Colores fijos: la piel neón y la ERP dan valores opuestos a las mismas variables.
    dialogo.style.cssText = 'max-width:min(480px,92vw);padding:24px;border-radius:16px;border:1px solid #666;background:#1e1e1e;color:#f5f5f5';
    dialogo.innerHTML = '<h2 id="' + id + '-titulo" style="margin:0 0 12px;color:#fff;font-size:1.35rem">' + escapar(titulo) + '</h2>' +
      cuerpo.map(function (p) { return '<p style="line-height:1.5;margin:0 0 12px;color:#f5f5f5">' + escapar(p) + '</p>'; }).join('') +
      '<p role="status" style="margin:0 0 12px;color:#ffd54a"></p><div style="display:flex;flex-wrap:wrap;gap:10px"></div>';
    var zona = dialogo.lastElementChild;
    botones.forEach(function (b) {
      var boton = document.createElement('button');
      boton.type = 'button';
      boton.className = 'btn btn--inline ' + (b.principal ? 'btn-primary' : 'btn-secondary');
      boton.textContent = b.texto;
      boton.addEventListener('click', function () { b.accion(dialogo, boton); });
      zona.appendChild(boton);
    });
    document.body.appendChild(dialogo);
    dialogo.showModal();
    return dialogo;
  }

  async function descargarDesdeDialogo(dialogo, boton, mensaje) {
    var estado = dialogo.querySelector('[role="status"]');
    boton.disabled = true;
    try {
      await descargarCopia();
      estado.textContent = mensaje;
    } catch (e) {
      estado.textContent = 'No se pudo preparar la copia. Inténtalo de nuevo.';
    } finally {
      boton.disabled = false;
    }
  }

  async function mostrarTraslado() {
    var local = await resumenLocal();
    var cerrar = { texto: 'Cerrar', accion: function (d) { d.close(); } };
    if (!local.fincas.length) {
      ponerDialogo('traslado-pwa', 'Aquí no hay datos', [
        'Este perfil de Microsoft Edge no tiene ninguna finca guardada.',
        'Si usas varios perfiles en Edge, cambia al perfil con el que trabajabas y abre esta misma página.',
      ], [cerrar]);
      return;
    }
    ponerDialogo('traslado-pwa', 'Tus datos están aquí', [
      'Esta copia incluye ' + plural(local.fincas.length, 'finca', 'fincas') + ' y ' + plural(local.animales, 'animal', 'animales') + '.',
      'Descárgala y vuelve a la aplicación de escritorio para elegir el archivo.',
    ], [
      { texto: 'Descargar copia', principal: true, accion: function (d, b) {
        descargarDesdeDialogo(d, b, 'Copia descargada. Ya puedes volver a la aplicación de escritorio. No borres los datos de Edge todavía.');
      } },
      cerrar,
    ]);
  }

  async function avisarCopia() {
    if (reciente(CLAVE_COPIA, DIAS_AVISO) || reciente(CLAVE_APLAZADO, DIAS_AVISO)) return;
    var local = await resumenLocal();
    if (!local.fincas.length) return;
    ponerDialogo('aviso-copia', 'Guarda una copia de tus datos', [
      'Vamos a renovar la aplicación de Windows. Al actualizarse, tendrás que traer tus datos a la versión nueva.',
      'No se borrarán, pero te recomendamos guardar una copia ahora. Solo tarda un momento.',
    ], [
      { texto: 'Descargar copia', principal: true, accion: function (d, b) {
        descargarDesdeDialogo(d, b, 'Copia descargada. Guárdala en un lugar seguro.');
      } },
      { texto: 'Ahora no', accion: function (d) { anotar(CLAVE_APLAZADO); d.close(); } },
    ]);
  }

  async function iniciarPwa() {
    // app.js abre la base de datos durante el arranque.
    for (var i = 0; i < 120 && !(window.App && window.db && window.db.objectStoreNames && window.Trazabilidad); i++) {
      await new Promise(function (r) { setTimeout(r, 500); });
    }
    if (!window.db || !window.App) return;
    if (new URLSearchParams(location.search).has('trasladar')) await mostrarTraslado();
    else await avisarCopia();
  }

  window.TrasladoEscritorio = {
    montarOpcion: montarOpcion,
    leerCopia: leerCopia,
    incompatibles: incompatibles,
    descargarCopia: descargarCopia,
    faltantes: faltantes,
    mostrarTraslado: mostrarTraslado,
    avisarCopia: avisarCopia,
  };

  if (esPwaWindows()) {
    iniciarPwa().catch(function (e) { console.warn('[Traslado] No se pudo mostrar el aviso:', e); });
  }
})();
