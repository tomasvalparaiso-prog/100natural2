/* Adaptador: da a la app la misma interfaz que window.claude.use("db" | "user" | "downloads")
   de claude.ai, pero guardando en Supabase (tabla «documentos», con RLS por rol).
   Debe cargarse después de vendor/supabase.js y antes del script principal de la app. */
(() => {
  "use strict";
  const CFG = window.PYA_SUPABASE;
  /* Antes de que arranque la app: si recuerda sesiones pero Supabase no tiene ninguna guardada, olvidarlas.
     Si no, la app se creería con sesión y recibiría listas vacías (y podría «conciliar» datos que no ve). */
  try {
    if (!localStorage.getItem("pya.supabase") && localStorage.getItem("pya.sesion.v1")) localStorage.removeItem("pya.sesion.v1");
  } catch (_) {}
  const sb = window.supabase.createClient(CFG.url, CFG.anonKey, {
    /* pkce: al volver de Google el código llega como ?code=… (no en el #, que la app usa para elegir la página). */
    auth: { persistSession: true, autoRefreshToken: true, storageKey: "pya.supabase", flowType: "pkce", detectSessionInUrl: true,
      /* Sin el candado compartido del navegador: con la app instalada y la página abierta en Chrome a la vez, una de las dos
         (congelada en segundo plano) podía quedarse con el candado y la otra se quedaba para siempre en «Conectando con la base de datos…». */
      lock: (_nombre, _espera, fn) => fn() },
    realtime: { params: { eventsPerSecond: 20 } },
  });
  /* Nunca esperar más de 8 s a la sesión guardada: si no responde, la app sigue igual (y pide entrar si hace falta). */
  const listo = Promise.race([sb.auth.getSession().catch(() => null), new Promise(r => setTimeout(() => r(null), 8000))]);

  /* ---------- Errores con la forma que espera la app (e.code) ---------- */
  function err(code, message, cause) { const e = new Error(message || code); e.code = code; if (cause) e.cause = cause; return e; }
  function traducir(e) {
    if (!e) return err("unknown");
    const c = String(e.code || ""), m = String(e.message || "");
    if (c === "42501" || /row-level security|permission denied/i.test(m)) return err("permission_denied", "Sin permiso para esta operación.", e);
    if (c === "P0002") return err("not_found", m, e);
    if (/Failed to fetch|NetworkError|fetch failed|Load failed|timeout/i.test(m) || c === "PGRST000" || c === "PGRST001") return err("unavailable", m, e);
    return err(c || "unknown", m, e);
  }
  const chk = r => { if (r.error) throw traducir(r.error); return r.data; };

  /* ---------- Instantáneas ---------- */
  function docSnap(col, id, data) {
    const exists = data !== undefined && data !== null;
    return { id, exists, ref: docRef(col, id), metadata: { fromCache: false, hasPendingWrites: false }, data: () => (exists ? data : undefined) };
  }
  function querySnap(col, filas) {
    const docs = filas.map(f => docSnap(col, f.id, f.data));
    return { docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false, hasPendingWrites: false },
      forEach: fn => docs.forEach(fn), docChanges: () => [] };
  }

  /* ---------- Escuchas en vivo: un canal para toda la tabla, se reparte por colección ---------- */
  const escuchas = new Map(); // coleccion -> Set(listener)
  const registro = new Set();  // todas las escuchas, en el orden en que la app se suscribió
  /* «Época» de sesión: sube en cada cambio de sesión. Una lectura que empezó en una época anterior
     se descarta, para no entregar a la app datos leídos con los permisos de otra sesión. */
  let epoca = 0;
  function avisar(col) {
    const set = escuchas.get(col); if (!set) return;
    for (const l of set) l.pedir();
  }
  function avisarTodos() { for (const l of registro) l.pedir(); }
  /* Al cambiar de sesión: leer TODAS las escuchas con la sesión nueva y recién entonces entregarlas, en orden
     de suscripción. Así la app nunca combina, p. ej., el stock real con una lista de pedidos aún vacía
     (su conciliación de bidones tomaría todos los pedidos como eliminados). */
  async function refrescarTodos() {
    epoca++;
    const ls = [...registro];
    for (const l of ls) l.cancelar();
    const rs = await Promise.all(ls.map(l => l.leer().then(s => ({ s }), e => ({ e }))));
    ls.forEach((l, i) => l.entregar(rs[i]));
  }
  let canal = null;
  function conectarCanal() {
    if (canal) return;
    canal = sb.channel("documentos")
      .on("postgres_changes", { event: "*", schema: "public", table: "documentos" }, p => {
        const col = (p.new && p.new.coleccion) || (p.old && p.old.coleccion);
        if (col) avisar(col);
      })
      .subscribe(estado => { if (estado === "SUBSCRIBED") avisarTodos(); });
  }
  function escuchar(col, leer, next, error) {
    let vivo = true, timer = null, enCurso = false, otraVez = false;
    const l = {
      leer,
      cancelar() { clearTimeout(timer); otraVez = false; },
      entregar(r) {
        if (!vivo) return;
        if (r.e) { if (error) error(r.e && r.e.code ? r.e : traducir(r.e)); }
        else next(r.s);
      },
      pedir() {
        if (!vivo) return;
        clearTimeout(timer);
        timer = setTimeout(async () => {
          if (enCurso) { otraVez = true; return; }
          enCurso = true;
          const mia = epoca;
          let r;
          try { r = { s: await leer() }; } catch (e) { r = { e }; }
          enCurso = false;
          if (mia === epoca) l.entregar(r); else otraVez = false; // la sesión cambió mientras leía: descartar
          if (otraVez) { otraVez = false; l.pedir(); }
        }, 120);
      },
    };
    if (!escuchas.has(col)) escuchas.set(col, new Set());
    escuchas.get(col).add(l);
    registro.add(l);
    conectarCanal();
    l.pedir();
    return () => { vivo = false; clearTimeout(timer); registro.delete(l); const s = escuchas.get(col); if (s) s.delete(l); };
  }

  /* ---------- Referencias ---------- */
  function partes(path) {
    const p = String(path).split("/").filter(Boolean);
    if (p.length !== 2) throw new TypeError("Ruta de documento no soportada: " + path);
    return p;
  }
  function nuevoId() {
    const a = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", b = crypto.getRandomValues(new Uint8Array(20));
    return Array.from(b, x => a[x % a.length]).join("");
  }
  const limpio = d => JSON.parse(JSON.stringify(d === undefined ? {} : d));

  function docRef(col, id) {
    const leer = async () => {
      await listo;
      const r = chk(await sb.from("documentos").select("id,data").eq("coleccion", col).eq("id", id).maybeSingle());
      return docSnap(col, id, r ? r.data : undefined);
    };
    return {
      id, path: col + "/" + id,
      parent: { id: col, path: col },
      get: leer,
      async set(data) {
        await listo;
        const fila = { coleccion: col, id, data: limpio(data) };
        // El registro de actividad solo admite agregar (y quien escribe no puede leerlo): insert simple.
        if (col === "registro_sistema") chk(await sb.from("documentos").insert(fila));
        else chk(await sb.from("documentos").upsert(fila, { onConflict: "coleccion,id" }));
        avisar(col);
      },
      async update(cambios) {
        await listo;
        chk(await sb.rpc("actualizar", { p_coleccion: col, p_id: id, p_cambios: limpio(cambios) }));
        avisar(col);
      },
      async delete() {
        await listo;
        chk(await sb.from("documentos").delete().eq("coleccion", col).eq("id", id));
        avisar(col);
      },
      onSnapshot(next, error) { return escuchar(col, leer, next, error); },
    };
  }

  function query(col, filtros, orden, lim) {
    const leer = async () => {
      await listo;
      const filas = chk(await sb.rpc("consultar", {
        p_coleccion: col, p_filtros: filtros, p_orden: orden ? orden[0] : null,
        p_desc: !!(orden && orden[1] === "desc"), p_limite: lim || 1000,
      }));
      return querySnap(col, filas || []);
    };
    return {
      where: (campo, op, valor) => query(col, [...filtros, [campo, op, valor]], orden, lim),
      orderBy: (campo, dir) => query(col, filtros, [campo, dir || "asc"], lim),
      limit: n => query(col, filtros, orden, Math.max(1, Math.min(5000, n | 0))),
      get: leer,
      onSnapshot: (next, error) => escuchar(col, leer, next, error),
    };
  }
  function collRef(col) {
    if (String(col).includes("/")) throw new TypeError("Subcolecciones no soportadas: " + col);
    return Object.assign(query(col, [], null, 1000), {
      id: col, path: col,
      doc: id => docRef(col, id === undefined ? nuevoId() : String(id)),
      async add(data) { const r = docRef(col, nuevoId()); await r.set(data); return r; },
    });
  }

  const db = Object.freeze({ doc: path => { const [c, i] = partes(path); return docRef(c, i); }, collection: collRef });

  /* ---------- Sesiones: inicio de sesión y registro en el servidor ---------- */
  let saliendo = false, entrando = 0, ultimoIngreso = 0;
  const RANGO = { admin: 3, repartidor: 2, agua: 2, papas: 2, pos: 2, utfsm: 2, prueba: 2, cliente: 1, pizzas: 1, prov: 1 };
  async function sesionActual() { const r = await Promise.race([sb.auth.getSession(), new Promise(res => setTimeout(() => res(null), 6000))]); const data = r && r.data; const u = data && data.session && data.session.user; return u ? (u.app_metadata || {}) : null; }
  async function llamar(cuerpo) {
    await listo;
    const { data, error } = await sb.functions.invoke("sesion", { body: cuerpo });
    if (error) {
      let b = null; try { b = await error.context.json(); } catch (_) {}
      if (b && b.error === "codigo") throw err("codigo", "Código incorrecto");
      if (b && b.error) throw err("rechazado", b.error);
      throw err("unavailable", String(error.message || error));
    }
    return data;
  }
  async function usarSesion(portal, s) {
    if (!s) return;
    const actual = await sesionActual();
    // Mantener una sesión de mayor rango (p. ej. el administrador que además entra como cliente).
    if (actual && actual.portal && (RANGO[actual.portal] || 0) > (RANGO[portal] || 0)) return;
    const r = await sb.auth.setSession(s);
    if (r.error) throw traducir(r.error);
    ultimoIngreso = Date.now();
    await refrescarTodos();
  }
  const pya = {
    /* Devuelve una instantánea de la cuenta (sin claveHash) o null si usuario/clave no coinciden. */
    async entrar(portal, usuario, clave) {
      entrando++;
      try {
        const r = await llamar({ accion: "entrar", portal, usuario, clave });
        if (!r || !r.ok) return null;
        await usarSesion(portal, r.sesion);
        return docSnap("cuenta", r.cuenta.id, r.cuenta.data);
      } finally { entrando--; ultimoIngreso = Date.now(); }
    },
    /* { ok, cuenta } o { existe: true }. Lanza err("codigo") si el código del personal no es correcto. */
    async registrar(portal, usuario, clave, datos, codigo, porAdmin) {
      entrando++;
      try {
        const r = await llamar({ accion: "registrar", portal, usuario, clave, datos, codigo, porAdmin: !!porAdmin });
        if (r && r.ok && r.sesion) await usarSesion(portal, r.sesion);
        return r || {};
      } finally { entrando--; ultimoIngreso = Date.now(); }
    },
    /* Entrar con Google (clientes): abre Google y vuelve a la página; al volver se termina el ingreso abajo. */
    async google() {
      try { sessionStorage.setItem("pya.google", String(Date.now())); } catch (_) {}
      const { error } = await sb.auth.signInWithOAuth({ provider: "google", options: { redirectTo: location.origin + "/", queryParams: { prompt: "select_account" } } });
      if (error) throw traducir(error);
    },
    salir: async () => { saliendo = true; try { await sb.auth.signOut(); } finally { saliendo = false; } avisarTodos(); },
    cliente: sb,
  };
  window.__pya = pya;

  /* Si la app ya no tiene ninguna sesión de la cuenta con la que entramos (cerró sesión), cerrar también aquí. */
  /* Mientras se inicia sesión (y unos segundos después) la app todavía no guardó su sesión: no revisar.
     Y solo cerrar si en dos revisiones seguidas la app no tiene la sesión. */
  let faltas = 0;
  setInterval(async () => {
    if (entrando || Date.now() - ultimoIngreso < 10000) { faltas = 0; return; }
    const m = await sesionActual(); if (!m || !m.cuenta) { faltas = 0; return; }
    let ses = {}; try { ses = JSON.parse(localStorage.getItem("pya.sesion.v1") || "{}") || {}; } catch (_) {}
    const sigue = Object.values(ses).some(v => v && (v.id === m.cuenta || v.usuario === m.cuenta));
    faltas = sigue ? 0 : faltas + 1;
    if (faltas >= 2) { faltas = 0; pya.salir(); }
  }, 3000);
  /* Si la sesión se pierde sin que nadie la cierre (venció y no se pudo renovar), recargar la página:
     así la app vuelve a comprobar sus sesiones en vez de recibir listas vacías creyendo que sigue con sesión. */
  sb.auth.onAuthStateChange(ev => {
    if (ev === "SIGNED_OUT" && !saliendo) {
      try { localStorage.removeItem("pya.sesion.v1"); } catch (_) {}
      let ultima = 0; try { ultima = Number(sessionStorage.getItem("pya.recarga") || 0); } catch (_) {}
      if (Date.now() - ultima > 60000) { try { sessionStorage.setItem("pya.recarga", String(Date.now())); } catch (_) {} location.reload(); }
      return;
    }
    if (ev === "TOKEN_REFRESHED") avisarTodos();
  });

  /* ---------- Vuelta desde Google: cambiar la sesión de Google por la de la cuenta de cliente ---------- */
  (async () => {
    let marca = 0; try { marca = Number(sessionStorage.getItem("pya.google") || 0); } catch (_) {}
    if (!marca) return;
    await listo;
    const { data } = await sb.auth.getSession();
    const u = data && data.session && data.session.user;
    if (!u || (u.app_metadata || {}).portal) { if (Date.now() - marca > 600000) try { sessionStorage.removeItem("pya.google"); } catch (_) {} return; }
    try { sessionStorage.removeItem("pya.google"); } catch (_) {}
    entrando++;
    const app = async () => { for (let i = 0; i < 60 && !window.pyaGoogle; i++) await new Promise(r => setTimeout(r, 250)); return window.pyaGoogle; };
    const toast = m => { try { (window.toastFn || (() => {}))(m); } catch (_) {} };
    try {
      const r = await llamar({ accion: "google", portal: "cliente" });
      const G = await app(); if (!G) return;
      if (r && r.ok) { await sb.auth.setSession(r.sesion); ultimoIngreso = Date.now(); await refrescarTodos(); G.entrar(r.cuenta); return; }
      if (r && r.nuevo) {
        const fin = await G.completar({ nombre: r.nombre, email: r.email, registrar: async datos => {
          const x = await llamar({ accion: "google_registrar", portal: "cliente", datos });
          if (!x || !x.ok) throw new Error((x && x.error) || "No se pudo crear la cuenta.");
          await sb.auth.setSession(x.sesion); ultimoIngreso = Date.now(); await refrescarTodos();
          return x.cuenta;
        } });
        if (fin) G.entrar(fin);
        else { await pya.salir(); }
        return;
      }
      toast("No se pudo entrar con Google. Intenta de nuevo.");
    } catch (e) {
      toast(e && e.code === "rechazado" ? e.message : "No se pudo entrar con Google. Revisa tu conexión e intenta de nuevo.");
      try { await pya.salir(); } catch (_) {}
    } finally { entrando--; ultimoIngreso = Date.now(); }
  })();

  /* ---------- Descargas: el navegador guarda el archivo ---------- */
  const downloads = Object.freeze({
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const url = URL.createObjectURL(blob), a = document.createElement("a");
      a.href = url; a.download = filename || "archivo"; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      return { status: "saved" };
    },
  });

  const user = Object.freeze({ can: async () => null, isOwner: () => false, canEdit: () => false });

  const caps = { db, user, downloads };
  window.claude = Object.freeze({ use: async nombre => { await listo; return caps[nombre] || null; } });
})();
