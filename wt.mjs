#!/usr/bin/env node
// wt — un árbol de trabajo (git worktree) por agente, para que dos agentes
// (o un agente y tú) no se pisen el trabajo en el mismo repo.
//
// Subcomandos: estado, entrar, aparcar, limpiar, vigilar.
// Sin dependencias: solo módulos de Node (>= 18) y `git` (>= 2.17) en el PATH.
//
// Reglas que no se rompen:
//   1) `wt` NUNCA borra ramas. Quitar un worktree borra la carpeta; la rama vive.
//   2) `wt entrar` crea la rama nueva saliendo SIEMPRE de la rama por defecto
//      (origin/<defecto> si hay remoto), nunca de la rama que tengas abierta.
//   3) `wt estado` y `wt vigilar` salen SIEMPRE con 0, aunque algo falle por
//      dentro: están pensados para que los llame un hook, y un hook que peta
//      bloquea todas las sesiones.
//   4) `wt limpiar` solo muestra lo que quitaría; borra únicamente con --aplicar.
//
// Licencia MIT. Ver LICENSE.

import { spawn, spawnSync } from "node:child_process";
import {
  readdirSync,
  readFileSync,
  lstatSync,
  statSync,
  existsSync,
  symlinkSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  appendFileSync,
} from "node:fs";
import { dirname, join, basename, resolve, isAbsolute, relative } from "node:path";
import { tmpdir } from "node:os";

const VERSION = "1.0.0";

// Dónde buscar repos: WT_RAIZ o, si no está, la carpeta actual.
const RAIZ_ESCANEO = resolve(process.env.WT_RAIZ || process.cwd());
const PROFUNDIDAD_MAX = Number(process.env.WT_PROFUNDIDAD || 6);
// Carpeta (relativa a la raíz de cada repo) donde `entrar` crea los worktrees.
const DIR_WORKTREES = process.env.WT_DIR || ".worktrees";

// Carpetas que no vale la pena recorrer al buscar repos.
const RUIDO = new Set([
  "node_modules",
  ".git",
  ".vscode",
  "dist",
  "build",
  ".astro",
  ".next",
  ".cache",
  ".claude",
  "out",
  "coverage",
  ".pnpm-store",
  ".turbo",
  ".venv",
  "venv",
  "__pycache__",
  "target",
]);

// --- utilidades ---------------------------------------------------------

// Ejecuta `fn`; si lanza, devuelve `valorSiFalla`.
const callarFallo = (fn, valorSiFalla) => {
  try {
    return fn();
  } catch {
    return valorSiFalla;
  }
};

// Resultados de git calculados por adelantado y en paralelo (`precalentar`). Solo
// existen durante un `listarTodo`; una clave ausente cae a la llamada síncrona.
const PRECALCULO = new Map();
const claveGit = (cwd, args) => `${cwd}\0${args.join("\0")}`;

// Lanza `git <args>` desde `cwd`. Nunca lanza: si falla, devuelve status=-1.
const ejecutar = (cwd, args, opciones = {}) => {
  const previo = PRECALCULO.get(claveGit(cwd, args));
  if (previo && Object.keys(opciones).length === 0) return previo;
  try {
    const r = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: opciones.timeout ?? 5000,
      stdio: ["ignore", "pipe", "pipe"],
      ...opciones,
    });
    return {
      status: r.status === null ? -1 : r.status,
      stdout: r.stdout || "",
      stderr: r.stderr || "",
      error: r.error?.message || "",
    };
  } catch (e) {
    return { status: -1, stdout: "", stderr: "", error: e?.message || "" };
  }
};

// Versión asíncrona de `ejecutar`: mismo timeout y formato; nunca rechaza.
const ejecutarAsync = (cwd, args) =>
  new Promise((listo) => {
    let salida = "";
    let errores = "";
    let hecho = false;
    let timedOut = false;
    let hijo = null;
    const fin = (r) => {
      if (hecho) return;
      hecho = true;
      clearTimeout(reloj);
      listo({ ...r, timedOut });
    };
    const reloj = setTimeout(() => {
      timedOut = true;
      hijo?.kill("SIGTERM");
    }, 5000);
    try {
      hijo = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      fin({ status: -1, stdout: "", stderr: "", error: e?.message || "" });
      return;
    }
    hijo.stdout.setEncoding("utf8").on("data", (d) => (salida += d));
    hijo.stderr.setEncoding("utf8").on("data", (d) => (errores += d));
    hijo.on("error", (e) => fin({ status: -1, stdout: salida, stderr: errores, error: e?.message || "" }));
    hijo.on("close", (codigo) =>
      fin({ status: codigo === null ? -1 : codigo, stdout: salida, stderr: errores, error: "" }),
    );
  });

// Lanza en paralelo una lista de `[cwd, args]` y guarda los resultados en PRECALCULO.
// Un timeout o un fallo de git SÍ se guarda (para que el fallo siga siendo un fallo);
// una llamada que ni se pudo lanzar no, y `ejecutar` la repetirá.
const precalentar = async (llamadas, concurrencia = 8) => {
  let siguiente = 0;
  const obrero = async () => {
    while (siguiente < llamadas.length) {
      const [cwd, args] = llamadas[siguiente++];
      const r = await ejecutarAsync(cwd, args);
      if (r.error && !r.timedOut) continue;
      PRECALCULO.set(claveGit(cwd, args), { status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrencia, llamadas.length) }, obrero));
};

// Variable numérica de entorno con valor por defecto.
const numeroEnv = (nombre, defecto) => {
  const v = process.env[nombre];
  if (v === undefined || v === "") return defecto;
  const n = Number(v);
  return Number.isFinite(n) ? n : defecto;
};

// Ruta canónica (symlinks resueltos) para comparar rutas de orígenes distintos.
const rutaReal = (ruta) => callarFallo(() => realpathSync(ruta), null) ?? resolve(ruta);

// --- /proc: sesiones vivas (Linux y WSL) --------------------------------
// En sistemas sin /proc (macOS) todo esto devuelve listas vacías: `wt` sigue
// funcionando, pero no puede detectar procesos dentro de un worktree.

const leerPpid = (pid) =>
  callarFallo(() => {
    const linea = readFileSync(`/proc/${pid}/stat`, "utf8");
    const cierra = linea.lastIndexOf(")"); // el nombre puede llevar espacios y paréntesis
    if (cierra < 0) return null;
    const campos = linea.slice(cierra + 1).trim().split(/\s+/);
    return Number(campos[1]) || null;
  }, null);

const leerCmdline = (pid) =>
  callarFallo(() => {
    const buf = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return buf.replace(/\0+$/g, "").replace(/\0/g, " ").trim();
  }, "");

// Arneses de agente que se reconocen por el nombre de su ejecutable. Se amplía con
// WT_ARNESES="otro,uno-mas".
const ARNESES_CONOCIDOS = [
  "claude",
  "codex",
  "opencode",
  "gemini",
  "aider",
  "hermes",
  ...String(process.env.WT_ARNESES || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
];
// Intérpretes: si el ejecutable es uno de estos, se mira el segundo token (el script).
const RUNTIMES_ARNES = new Set(["node", "node20", "node22", "bun", "deno", "python3", "python"]);

// Clasifica un proceso por el NOMBRE de su ejecutable (primer token, o el segundo si el
// primero es un intérprete), nunca por una subcadena suelta: un `tail -f ~/.claude/x` o
// un `grep codex fichero` no son sesiones. Nunca se mira el tercer token: así un
// `python -m servicio` permanente no cuenta como sesión viva para siempre.
const detectarArnesDeCmdline = (cmdline) => {
  if (!cmdline) return null;
  const tks = cmdline.split(/\s+/).filter(Boolean);
  if (!tks[0]) return null;
  let nombre = basename(tks[0]);
  if (RUNTIMES_ARNES.has(nombre) && tks.length > 1) {
    const segundo = basename(tks[1]);
    if (segundo) nombre = segundo;
  }
  return ARNESES_CONOCIDOS.includes(nombre) ? nombre : null;
};

const leerCwdProc = (pid) => callarFallo(() => readlinkSync(`/proc/${pid}/cwd`), null);

// Mapa pid → [hijos], en una sola pasada por /proc.
const mapaHijos = () => {
  const hijosDe = new Map();
  for (const nombre of callarFallo(() => readdirSync("/proc"), [])) {
    if (!/^\d+$/.test(nombre)) continue;
    const pid = Number(nombre);
    const pp = leerPpid(pid);
    if (pp === null) continue;
    if (!hijosDe.has(pp)) hijosDe.set(pp, []);
    hijosDe.get(pp).push(pid);
  }
  return hijosDe;
};

const descendientesDe = (raices, hijosDe) => {
  const set = new Set();
  const cola = [...raices];
  while (cola.length > 0) {
    const p = cola.shift();
    if (set.has(p)) continue;
    set.add(p);
    const hijos = hijosDe.get(p);
    if (hijos) cola.push(...hijos);
  }
  return set;
};

// Cadena de ancestros de este proceso (incluido), sin llegar al pid 1.
const cadenaAncestros = () => {
  const cadena = [];
  let pid = process.pid;
  let safety = 0;
  while (pid && pid > 1 && safety++ < 64) {
    cadena.push(pid);
    pid = leerPpid(pid);
  }
  return cadena;
};

// «Mi sesión» en sentido AMPLIO: el ancestro más alto que sea un arnés de agente (o, si
// no hay ninguno, el más alto de la cadena) y todo lo que cuelga de él. Así los
// subagentes y comandos hermanos de la misma sesión no cuentan como sesión ajena.
const propios = (hijosDe = mapaHijos()) => {
  const cadena = cadenaAncestros();
  if (cadena.length === 0) return new Set();
  let raiz = null;
  for (const p of cadena) {
    const cmd = leerCmdline(p);
    if (cmd && (detectarArnesDeCmdline(cmd) || /(^|\/)claude(\s|$)/.test(cmd))) raiz = p;
  }
  if (raiz === null) raiz = cadena[cadena.length - 1];
  if (!raiz || raiz <= 1) return new Set();
  return descendientesDe([raiz], hijosDe);
};

// «Mi sesión» en sentido ESTRICTO: mis ancestros directos y mis descendientes, nunca
// hermanos. Lo usa `limpiar`: un proceso de una sesión hermana dentro de un worktree
// también lo protege.
const propiosEstrictos = (hijosDe = mapaHijos()) => {
  const set = descendientesDe([process.pid], hijosDe);
  for (const p of cadenaAncestros()) set.add(p);
  return set;
};

// Todos los procesos ajenos con su cwd, en un único recorrido de /proc.
const procesosAjenos = () => {
  const hijosDe = mapaHijos();
  const estrictos = propiosEstrictos(hijosDe);
  const amplios = propios(hijosDe);
  const resultado = [];
  for (const nombre of callarFallo(() => readdirSync("/proc"), [])) {
    if (!/^\d+$/.test(nombre)) continue;
    const pid = Number(nombre);
    // El pid 1 nunca es una sesión (en un sandbox puede ser el envoltorio, con tu cwd).
    if (pid <= 1) continue;
    const propioEstricto = estrictos.has(pid);
    const propioAmplio = amplios.has(pid);
    if (propioEstricto && propioAmplio) continue;
    const cwd = leerCwdProc(pid);
    if (!cwd) continue;
    resultado.push({ pid, cwd, propioAmplio, propioEstricto });
  }
  return resultado;
};

// Sesiones de agente ajenas (vivas) en el sistema: `{ pid, cwd, arnes }`.
const sesionesVivas = (procs = procesosAjenos()) => {
  const resultado = [];
  for (const { pid, cwd, propioAmplio } of procs) {
    if (propioAmplio) continue;
    const arnes = detectarArnesDeCmdline(leerCmdline(pid));
    if (!arnes) continue;
    resultado.push({ pid, cwd, arnes });
  }
  return resultado;
};

// Procesos ajenos (cualquier ejecutable) con el cwd dentro de `ruta`.
const procesosEn = (ruta, procs) => {
  const r = rutaReal(ruta);
  const resultado = [];
  for (const p of procs) {
    if (p.propioEstricto) continue;
    if (p.cwd !== r && !p.cwd.startsWith(r + "/")) continue;
    const cmd = leerCmdline(p.pid) || "(sin cmdline)";
    resultado.push({ pid: p.pid, cmd: cmd.length > 60 ? cmd.slice(0, 57) + "..." : cmd });
  }
  return resultado;
};

// Sesiones ajenas cuyo cwd está dentro de `ruta`.
const sesionesAjenasEn = (ruta, sesiones) => {
  const r = rutaReal(ruta);
  return sesiones.filter((s) => s.cwd === r || s.cwd.startsWith(r + "/"));
};

const arnesesDe = (lista) => [...new Set(lista.map((o) => o?.arnes).filter(Boolean))].sort();

// --- descubrimiento de repos --------------------------------------------

// Si `ruta` es un worktree (su .git es un fichero `gitdir: ...`), devuelve su repo principal.
const comoWorktree = (ruta) =>
  callarFallo(() => {
    if (lstatSync(join(ruta, ".git")).isDirectory()) return null;
    const m = /^gitdir:\s*(.+)$/.exec(readFileSync(join(ruta, ".git"), "utf8").trim());
    if (!m) return null;
    const gitdir = resolve(ruta, m[1]); // <repo>/.git/worktrees/<nombre>
    return { mainRepo: dirname(dirname(dirname(gitdir))), nombre: basename(ruta) };
  }, null);

// Recorre `raiz` buscando repos principales (.git como directorio). Sigue bajando dentro
// de un repo, porque puede haber repos anidados.
const descubrirPrincipales = (raiz) => {
  const principales = [];
  const visitar = (dir, profundidad) => {
    if (profundidad < 0) return;
    const entradas = callarFallo(() => readdirSync(dir, { withFileTypes: true }), null);
    if (!entradas) return;
    if (entradas.some((e) => e.name === ".git")) {
      const s = callarFallo(() => lstatSync(join(dir, ".git")), null);
      if (s && s.isDirectory()) principales.push(dir);
    }
    for (const e of entradas) {
      if (!e.isDirectory() || RUIDO.has(e.name)) continue;
      visitar(join(dir, e.name), profundidad - 1);
    }
  };
  try {
    visitar(resolve(raiz), PROFUNDIDAD_MAX);
  } catch {
    /* un directorio que desaparece a media lectura no puede tumbar wt */
  }
  return principales;
};

// Worktrees de `repo` (sin el árbol principal) cuya carpeta todavía existe.
const listarWorktrees = (repo) => {
  const r = ejecutar(repo, ["worktree", "list", "--porcelain"]);
  if (r.status !== 0) return [];
  const rutas = r.stdout
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length).trim());
  return rutas.filter((a) => a !== repo && callarFallo(() => lstatSync(a).isDirectory(), false));
};

// Sube desde `ruta` hasta la primera carpeta con `.git` (fichero o directorio).
const arbolDe = (ruta) => {
  let actual = resolve(ruta);
  while (true) {
    if (callarFallo(() => lstatSync(join(actual, ".git")), null)) return actual;
    const padre = dirname(actual);
    if (padre === actual) return null;
    actual = padre;
  }
};

// Repo PRINCIPAL que contiene `ruta`, aunque `ruta` esté dentro de un worktree.
const repoPrincipalDe = (ruta) => {
  const arbol = arbolDe(ruta);
  if (!arbol) return null;
  return comoWorktree(arbol)?.mainRepo ?? arbol;
};

// --- información de un repo ---------------------------------------------

const ramaPorDefecto = (repo) => {
  const r1 = ejecutar(repo, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (r1.status === 0) {
    const m = /^refs\/remotes\/origin\/(.+)$/.exec(r1.stdout.trim());
    if (m) return m[1];
  }
  const r2 = ejecutar(repo, ["branch", "-l", "main", "master"]);
  if (r2.status === 0) {
    const lineas = r2.stdout
      .trim()
      .split("\n")
      .map((s) => s.trim().replace(/^\*\s*/, ""))
      .filter(Boolean);
    if (lineas.length > 0) return lineas[0];
  }
  const r3 = ejecutar(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (r3.status === 0) return r3.stdout.trim();
  return "main";
};

// Base para ramas nuevas: `origin/<defecto>` si existe; la local solo si no hay remoto.
const refDefectoRemota = (repo) => {
  const d = ramaPorDefecto(repo);
  const r = ejecutar(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${d}`]);
  return r.status === 0 ? `origin/${d}` : d;
};

const ramaActual = (repo) => {
  const r = ejecutar(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return r.status === 0 ? r.stdout.trim() : "";
};

const sucioTrackeado = (repo) => {
  const r = ejecutar(repo, ["status", "--porcelain", "--untracked-files=no"]);
  if (r.status !== 0) return 0;
  return r.stdout.split("\n").filter(Boolean).length;
};

// Ref completa con la que contar los commits propios de un worktree: la rama por defecto
// local o, si no hay copia local, la de origin. null si no se puede fijar: rama por
// defecto inexistente (un renombrado master→main a medias), o «HEAD» (el principal está
// suelto, y `HEAD..HEAD` dentro del worktree daría 0 siempre). null = no se sabe.
const refParaContar = (repo, ramaDefecto) => {
  if (!ramaDefecto || ramaDefecto === "HEAD") return null;
  for (const ref of [`refs/heads/${ramaDefecto}`, `refs/remotes/origin/${ramaDefecto}`]) {
    if (ejecutar(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).status === 0) return ref;
  }
  return null;
};

// Commits de HEAD que no están en `refBase`. Fallo cerrado: si no hay base o git falla,
// devuelve null y lo apunta en `fallos`; quien decide borrar lo trata como NO quitable.
const commitsFueraDe = (repo, refBase, fallos = null) => {
  if (!refBase) {
    fallos?.push("no sé cuál es la rama por defecto");
    return null;
  }
  const r = ejecutar(repo, ["rev-list", "--count", `${refBase}..HEAD`]);
  const n = Number(r.stdout.trim());
  if (r.status !== 0 || r.stdout.trim() === "" || !Number.isInteger(n)) {
    fallos?.push("rev-list");
    return null;
  }
  return n;
};

// Ramas (locales o de origin) que contienen el HEAD del árbol. Con HEAD suelto es la
// única prueba de que quitar el worktree no deja commits huérfanos. null si git falla.
const refsConHead = (repo, fallos = null) => {
  const r = ejecutar(repo, ["for-each-ref", "--contains", "HEAD", "--format=%(refname)", "refs/heads", "refs/remotes"]);
  if (r.status !== 0) {
    fallos?.push("for-each-ref");
    return null;
  }
  return r.stdout.split("\n").filter(Boolean);
};

// ¿El HEAD del árbol está publicado? Lo está si la rama existe en origin Y el HEAD
// está contenido en ella (un commit local de más no está publicado). Sin red mira la
// ref local de seguimiento (instantáneo, pero del último fetch); con red pregunta al
// remoto (lento). Un HEAD suelto nunca cuenta como publicado: sus commits no están en
// ninguna rama y quitar el worktree los dejaría huérfanos. Equivocarse por debajo es
// inofensivo: «no publicada» deja el árbol como NO quitable.
const headContenidoEn = (repo, sha) =>
  ejecutar(repo, ["merge-base", "--is-ancestor", "HEAD", sha]).status === 0;

const ramaPublicada = (repo, rama, { red = false } = {}) => {
  if (!rama || rama === "HEAD") return false;
  const local = ejecutar(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${rama}`]);
  if (local.status === 0 && local.stdout.trim().length > 0) return headContenidoEn(repo, local.stdout.trim());
  if (!red) return false;
  const r = ejecutar(repo, ["ls-remote", "--heads", "origin", `refs/heads/${rama}`], { timeout: 8000 });
  const sha = r.status === 0 ? r.stdout.trim().split(/\s+/)[0] : "";
  return Boolean(sha) && headContenidoEn(repo, sha);
};

const ultimoCommitIso = (repo) => {
  const r = ejecutar(repo, ["log", "-1", "--format=%cI"]);
  return r.status === 0 ? r.stdout.trim() : "";
};

// --- reglas anti-borrado de `limpiar` -----------------------------------
// Un worktree NO es quitable si: tiene cambios sin commitear; tiene commits sin
// publicar; hay una sesión de agente dentro; hay CUALQUIER proceso con el cwd dentro
// (regla A); se creó o movió HEAD hace poco (C); tiene ficheros sin trackear que
// `--force` se llevaría (D); git no respondió o no se pudo comprobar algo (p. ej. cuál es
// la rama por defecto); tiene HEAD suelto y su commit no está en ninguna rama; o contiene
// otro worktree no quitable (E). Regla general: ante la duda, no se borra.

// Enlaces que pone `wt entrar` y que no cuentan como trabajo sin guardar.
const ENLACES_WT = new Set(["node_modules", ".env", ".env.local"]);

// Minutos desde que el worktree se creó o movió HEAD; null si no se sabe. Se mide con
// `logs/HEAD` y el fichero `gitdir` del worktree, no con `index` (lo refresca cualquier
// `git status`).
const minutosDeActividad = (ruta, fallos = null) => {
  const g = ejecutar(ruta, ["rev-parse", "--absolute-git-dir"]);
  if (g.status !== 0 || !g.stdout.trim()) {
    fallos?.push("rev-parse");
    return null;
  }
  const gitdir = g.stdout.trim();
  const mtimes = [];
  const log = callarFallo(() => statSync(join(gitdir, "logs", "HEAD")).mtimeMs, null);
  if (log !== null) mtimes.push(log);
  const creado =
    callarFallo(() => statSync(join(gitdir, "gitdir")).mtimeMs, null) ??
    callarFallo(() => statSync(gitdir).mtimeMs, null);
  if (creado !== null) mtimes.push(creado);
  if (mtimes.length === 0) return null;
  return Math.max(0, (Date.now() - Math.max(...mtimes)) / 60000);
};

// Cambios trackeados y ficheros sin trackear (no ignorados) de un árbol, en una sola
// llamada. Se descuentan los enlaces de `wt entrar`, lo que cuelga de `.claude/` (estado
// del arnés) y las carpetas que contienen otro worktree (eso lo decide la regla E).
const estadoArbol = (ruta, anidados = [], fallos = null) => {
  const r = ejecutar(ruta, ["status", "--porcelain", "--untracked-files=all"]);
  if (r.status !== 0) {
    fallos?.push("status");
    return { sucio: 0, sinTrackear: 0 };
  }
  let sucio = 0;
  let sinTrackear = 0;
  for (const linea of r.stdout.split("\n")) {
    if (!linea) continue;
    if (!linea.startsWith("?? ")) {
      sucio++;
      continue;
    }
    let f = linea.slice(3);
    if (f.startsWith('"') && f.endsWith('"')) f = f.slice(1, -1);
    if (f === ".claude" || f.startsWith(".claude/")) continue;
    if (ENLACES_WT.has(f) && callarFallo(() => lstatSync(join(ruta, f)).isSymbolicLink(), false)) continue;
    const abs = join(ruta, f.replace(/\/$/, ""));
    if (anidados.some((a) => a === abs || a.startsWith(abs + "/"))) continue;
    sinTrackear++;
  }
  return { sucio, sinTrackear };
};

// --- composición del estado completo ------------------------------------

const infoWorktree = (ruta, refBase, sesiones, { red = false, ctx = {} } = {}) => {
  const fallosGit = []; // si git falla, el árbol NO es quitable (fallo cerrado)
  const rama = ramaActual(ruta);
  if (!rama) fallosGit.push("rev-parse HEAD");
  const commits = commitsFueraDe(ruta, refBase, fallosGit);
  const pub = ramaPublicada(ruta, rama, { red });
  // HEAD suelto: solo es quitable si su commit está en alguna rama (local o de origin).
  const suelto = rama === "HEAD";
  const refsHead = suelto ? refsConHead(ruta, fallosGit) : null;
  const sueltoHuerfano = suelto && refsHead !== null && refsHead.length === 0;
  const ult = ultimoCommitIso(ruta);
  const sesion = sesionesAjenasEn(ruta, sesiones);
  const procesos = procesosEn(ruta, ctx.procs || []);
  const actividad = minutosDeActividad(ruta, fallosGit);
  const reciente = actividad !== null && actividad < numeroEnv("WT_LIMPIAR_RECIENTE_MIN", 120);
  const nidos = (ctx.nidos || []).filter((n) => n.startsWith(resolve(ruta) + "/"));
  const { sucio: suc, sinTrackear: sinTrack } = estadoArbol(ruta, nidos, fallosGit);
  const quitable =
    suc === 0 &&
    commits !== null &&
    (commits === 0 || pub) &&
    (!suelto || (refsHead !== null && refsHead.length > 0)) &&
    sesion.length === 0 &&
    procesos.length === 0 &&
    !reciente &&
    sinTrack === 0 &&
    fallosGit.length === 0;
  let etiqueta = rama;
  if (suelto) {
    const h = ejecutar(ruta, ["rev-parse", "--short", "HEAD"]);
    const sha = h.status === 0 ? h.stdout.trim() : "";
    etiqueta = sha ? `(HEAD suelto ${sha})` : "(HEAD suelto)";
  }
  return {
    ruta,
    rama,
    etiqueta,
    suelto,
    sueltoHuerfano,
    commitsFuera: commits,
    publicada: pub,
    sucioTrackeado: suc,
    ultimoCommit: ult,
    sesionAjena: sesion,
    procesosDentro: procesos,
    actividadMin: actividad === null ? null : Math.round(actividad),
    actividadReciente: reciente,
    sinTrackear: sinTrack,
    gitNoRespondio: fallosGit,
    contieneNoQuitable: [],
    contieneFuera: [],
    quitable,
  };
};

const infoRepo = (rutaRepo, worktrees, sesiones, { red = false, ctx = {} } = {}) => {
  const ramaDefecto = ramaPorDefecto(rutaRepo);
  const refBase = refParaContar(rutaRepo, ramaDefecto);
  return {
    ruta: rutaRepo,
    nombre: basename(rutaRepo),
    ramaPorDefecto: ramaDefecto,
    ramaActual: ramaActual(rutaRepo),
    sucioTrackeado: sucioTrackeado(rutaRepo),
    sesionAjena: sesionesAjenasEn(rutaRepo, sesiones),
    arboles: worktrees.map((w) => infoWorktree(w, refBase, sesiones, { red, ctx })),
  };
};

// `red`: preguntar al remoto si cada rama está publicada (lo pide `limpiar`).
// `repos`: nombres a los que `limpiar` limita su acción; un worktree que contenga otro de
// un repo fuera del filtro no es quitable.
const listarTodo = async ({ red = false, repos: filtroRepos = null } = {}) => {
  try {
    return await listarTodoSinCache({ red, repos: filtroRepos });
  } finally {
    PRECALCULO.clear();
  }
};

const listarTodoSinCache = async ({ red, repos: filtroRepos }) => {
  const principales = descubrirPrincipales(RAIZ_ESCANEO).sort();
  const procs = procesosAjenos();
  const sesiones = sesionesVivas(procs);
  const porRepo = principales.map((r) => [r, listarWorktrees(r)]);
  const llamadas = [];
  for (const [r, w] of porRepo) {
    const base = refParaContar(r, ramaPorDefecto(r));
    llamadas.push([r, ["status", "--porcelain", "--untracked-files=no"]]);
    for (const a of w) {
      llamadas.push([a, ["status", "--porcelain", "--untracked-files=all"]]);
      llamadas.push([a, ["rev-parse", "--abbrev-ref", "HEAD"]]);
      if (base) llamadas.push([a, ["rev-list", "--count", `${base}..HEAD`]]);
      llamadas.push([a, ["log", "-1", "--format=%cI"]]);
      llamadas.push([a, ["rev-parse", "--absolute-git-dir"]]);
    }
  }
  await precalentar(llamadas);
  const ctx = { procs, nidos: porRepo.flatMap(([, w]) => w.map((x) => resolve(x))) };
  const repos = porRepo.map(([r, w]) => infoRepo(r, w, sesiones, { red, ctx }));
  // Regla E, de más profundo a menos: al decidir el padre ya está decidido el anidado.
  const todos = repos.flatMap((r) => r.arboles.map((a) => ({ repo: r.nombre, a })));
  todos.sort((x, y) => y.a.ruta.length - x.a.ruta.length);
  for (const { repo, a } of todos) {
    const enFiltro = !filtroRepos || filtroRepos.includes(repo);
    for (const o of todos) {
      if (o.a === a || !resolve(o.a.ruta).startsWith(resolve(a.ruta) + "/")) continue;
      if (enFiltro && filtroRepos && !filtroRepos.includes(o.repo)) {
        a.contieneFuera.push(`${o.repo}/${o.a.etiqueta}`);
        continue;
      }
      if (o.a.quitable) continue;
      a.contieneNoQuitable.push(`${o.repo}/${o.a.etiqueta}`);
    }
    if (a.contieneNoQuitable.length > 0 || a.contieneFuera.length > 0) a.quitable = false;
  }
  let arbolesTotal = 0;
  let quitables = 0;
  let conSesion = 0;
  let fueraDefecto = 0;
  for (const r of repos) {
    arbolesTotal += r.arboles.length;
    for (const a of r.arboles) {
      if (a.quitable) quitables++;
      if (a.sesionAjena.length > 0) conSesion++;
    }
    if (r.ramaActual !== r.ramaPorDefecto) fueraDefecto++;
  }
  return {
    repos,
    resumen: {
      arboles: arbolesTotal,
      quitables,
      arbolesConSesionAjena: conSesion,
      reposFueraDeDefecto: fueraDefecto,
    },
  };
};

// Motivos legibles por los que un árbol no es quitable.
const motivosNoQuitable = (a) => {
  const motivos = [];
  if (a.sucioTrackeado > 0) motivos.push(`${a.sucioTrackeado} cambios sin commitear`);
  if (a.commitsFuera > 0 && !a.publicada) motivos.push(`${a.commitsFuera} commits sin publicar`);
  if (a.sueltoHuerfano) motivos.push("HEAD suelto con commits que no están en ninguna rama");
  if (a.sesionAjena.length > 0)
    motivos.push(`sesión de agente dentro (${a.sesionAjena.map((s) => `${s.arnes} pid ${s.pid}`).join(", ")})`);
  if (a.procesosDentro.length > 0) {
    const lista = a.procesosDentro.slice(0, 3).map((p) => `pid ${p.pid}: ${p.cmd}`);
    const mas = a.procesosDentro.length > 3 ? `; +${a.procesosDentro.length - 3} más` : "";
    motivos.push(`proceso dentro (${lista.join("; ")}${mas})`);
  }
  if (a.actividadReciente) motivos.push(`actividad reciente (hace ${a.actividadMin} min)`);
  if (a.sinTrackear > 0) motivos.push(`${a.sinTrackear} ficheros sin trackear`);
  if (a.gitNoRespondio.length > 0) motivos.push(`no se pudo comprobar con git, ante la duda se queda (${a.gitNoRespondio.join(", ")})`);
  for (const n of a.contieneNoQuitable) motivos.push(`contiene worktree no quitable: ${n}`);
  for (const n of a.contieneFuera) motivos.push(`contiene worktree de otro repo fuera del filtro: ${n}`);
  return motivos;
};

// --- subcomandos --------------------------------------------------------

const AYUDA = `wt ${VERSION} — un worktree de git por agente, para que no se pisen

Uso:
  wt                            Muestra esta ayuda.
  wt estado [--json] [--red]    Lista los repos y sus worktrees bajo la raíz.
  wt entrar <slug> [repo]       Abre (o crea) el worktree <slug> e imprime su ruta.
                                Sin [repo], usa el repo de la carpeta actual.
  wt aparcar [repo...|--todos]  Devuelve los árboles principales a su rama por defecto.
  wt limpiar [repo...] [--aplicar]
                                Muestra los worktrees muertos; con --aplicar los quita
                                (la carpeta, nunca la rama). Mira TODOS los worktrees
                                de cada repo, también los que no creó \`wt\`.
  wt vigilar <ruta> [--json]    ¿Hay otra sesión de agente viva en el árbol de <ruta>?
  wt --version                  Versión.

Reglas:
  - Quitar un worktree borra la carpeta; la rama NUNCA se borra.
  - \`entrar\` crea la rama nueva saliendo SIEMPRE de la rama por defecto.
  - "pub" = la rama está en origin y contiene el HEAD. Se mira primero la ref local de
    origin (del último fetch); solo si no existe, \`estado --red\` y \`limpiar\` preguntan
    al remoto. \`estado\` sin \`--red\` no toca la red.
  - \`limpiar\` no quita un worktree si hay la menor duda: cambios, commits sin publicar,
    HEAD suelto cuyo commit no está en ninguna rama, un proceso dentro, actividad
    reciente, ficheros sin trackear o cualquier consulta a git que falle.
  - \`estado\` y \`vigilar\` salen con 0 aunque algo falle por dentro.

Variables de entorno:
  WT_RAIZ        Dónde buscar repos (por defecto: la carpeta actual).
  WT_PROFUNDIDAD Profundidad máxima de búsqueda (por defecto: 6).
  WT_DIR         Carpeta de los worktrees dentro de cada repo (por defecto: .worktrees).
  WT_ARNESES     Nombres de ejecutable extra que cuentan como sesión de agente (coma).
  WT_SIN_FETCH=1 \`entrar\` no hace fetch antes de crear la rama.
  WT_LIMPIAR_RECIENTE_MIN  Un worktree creado o con HEAD movido hace menos de N minutos
                 no se quita (por defecto: 120; 0 lo desactiva).
`;

const cmdEstado = async (argv) => {
  const datos = await listarTodo({ red: argv.includes("--red") });
  if (argv.includes("--json")) {
    process.stdout.write(JSON.stringify(datos, null, 2) + "\n");
    return;
  }
  const lineas = [`Worktrees bajo ${RAIZ_ESCANEO} (profundidad ≤ ${PROFUNDIDAD_MAX}):`];
  if (datos.repos.length === 0) lineas.push("", "  (ningún repo git aquí; prueba WT_RAIZ=<carpeta>)");
  for (const r of datos.repos) {
    const sesionTxt =
      r.sesionAjena.length > 0 ? `  sesión ajena: ${r.sesionAjena.map((s) => `${s.arnes}:${s.pid}`).join(",")}` : "";
    lineas.push("", `▸ ${r.nombre}  (${r.ruta})`);
    lineas.push(`  defecto=${r.ramaPorDefecto}  actual=${r.ramaActual}  sucio=${r.sucioTrackeado}${sesionTxt}`);
    if (r.arboles.length === 0) {
      lineas.push("  (sin worktrees)");
      continue;
    }
    for (const a of r.arboles) {
      const arneses = arnesesDe(a.sesionAjena);
      const marca = a.quitable ? "quitable" : arneses.length > 0 ? `vivo:${arneses.join("+")}` : "se queda";
      lineas.push(
        `  · ${(a.etiqueta || a.rama).padEnd(34)}  +${String(a.commitsFuera ?? "?").padStart(3)}  ${a.publicada ? "pub" : "---"}  sucio:${a.sucioTrackeado}  ${marca}`,
      );
    }
  }
  const re = datos.resumen;
  lineas.push(
    "",
    `Resumen: ${re.arboles} worktrees · ${re.quitables} quitables · ${re.arbolesConSesionAjena} con sesión ajena · ${re.reposFueraDeDefecto} repos fuera de su rama por defecto.`,
  );
  process.stdout.write(lineas.join("\n") + "\n");
};

// Añade la carpeta de worktrees a .git/info/exclude para que el repo principal no la
// vea como «sin trackear». Si ya está ignorada (por .gitignore o exclude), no hace nada.
const excluirDirWorktrees = (repo) => {
  const prueba = join(DIR_WORKTREES, "x");
  if (ejecutar(repo, ["check-ignore", "-q", prueba]).status === 0) return;
  const g = ejecutar(repo, ["rev-parse", "--git-common-dir"]);
  if (g.status !== 0) return;
  const gitDir = resolve(repo, g.stdout.trim());
  try {
    mkdirSync(join(gitDir, "info"), { recursive: true });
    appendFileSync(join(gitDir, "info", "exclude"), `\n/${DIR_WORKTREES.replace(/^\/+|\/+$/g, "")}/\n`, "utf8");
    process.stderr.write(`Añadido /${DIR_WORKTREES}/ a .git/info/exclude.\n`);
  } catch {
    /* si no se puede, el repo solo verá la carpeta como sin trackear */
  }
};

const cmdEntrar = (argv) => {
  const [slug, repoArg] = argv;
  if (!slug) {
    process.stderr.write("Falta el slug del worktree: wt entrar <slug> [repo]\n");
    process.exit(1);
  }
  if (!/^[A-Za-z0-9._][A-Za-z0-9._\/-]*$/.test(slug) || slug.includes("..")) {
    process.stderr.write(`Slug no válido: «${slug}». Usa letras, números, punto, guion y barra.\n`);
    process.exit(1);
  }

  let repo = null;
  if (repoArg) {
    const candidato = resolve(repoArg);
    if (existsSync(candidato)) repo = repoPrincipalDe(candidato);
    if (!repo) {
      // Por nombre de carpeta bajo la raíz.
      repo = descubrirPrincipales(RAIZ_ESCANEO).find((r) => basename(r) === repoArg) || null;
    }
  } else {
    repo = repoPrincipalDe(process.cwd());
  }
  if (!repo) {
    process.stderr.write("No encuentro el repo (la carpeta actual no está en un repo git, o el nombre no existe bajo WT_RAIZ).\n");
    process.exit(1);
  }

  const dirWorktrees = resolve(repo, DIR_WORKTREES);
  const ruta = join(dirWorktrees, slug);

  // El worktree tiene que quedar DENTRO del repo: un `.worktrees` (o una carpeta del slug)
  // que sea un enlace simbólico, o un WT_DIR absoluto o con «..», haría escribir fuera.
  // Cada tramo se mira con lstat (sin seguir enlaces) y, tras crear la carpeta, la ruta real.
  const fueraDelRepo = (() => {
    const rel = relative(repo, ruta);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return `${ruta} queda fuera del repo`;
    let actual = repo;
    for (const tramo of rel.split("/")) {
      actual = join(actual, tramo);
      const st = callarFallo(() => lstatSync(actual), null);
      if (!st) break;
      if (st.isSymbolicLink()) return `${actual} es un enlace simbólico`;
    }
    return null;
  })();
  if (fueraDelRepo) {
    process.stderr.write(`Me niego: ${fueraDelRepo} y el worktree acabaría fuera de ${repo}.\n`);
    process.exit(1);
  }

  if (existsSync(ruta)) {
    if (comoWorktree(ruta)) {
      process.stdout.write(ruta + "\n");
      return;
    }
    process.stderr.write(`Ya existe ${ruta} pero no es un worktree.\n`);
    process.exit(1);
  }

  // Con remoto, fetch antes de decidir. Sin red no es un error: se sigue con lo local.
  const tieneOrigin = ejecutar(repo, ["remote", "get-url", "origin"]).status === 0;
  if (tieneOrigin && process.env.WT_SIN_FETCH !== "1") {
    const f = ejecutar(repo, ["fetch", "--prune", "origin"], { timeout: 15000 });
    if (f.status !== 0) process.stderr.write("Sin red: uso la copia local de origin.\n");
  }

  const existeRef = (ref) => ejecutar(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).status === 0;
  const cuenta = (rango) => {
    const r = ejecutar(repo, ["rev-list", "--count", rango]);
    return r.status === 0 ? parseInt(r.stdout.trim(), 10) : 0;
  };
  const esAncestro = (a, b) => ejecutar(repo, ["merge-base", "--is-ancestor", a, b]).status === 0;
  const sha = (ref) => ejecutar(repo, ["rev-parse", ref]).stdout.trim();

  const L = `refs/heads/${slug}`;
  const R = `refs/remotes/origin/${slug}`;
  const hayL = existeRef(L);
  const hayR = existeRef(R);
  const base = refDefectoRemota(repo);

  const asegurarUpstream = (wtRuta) => {
    if (ejecutar(wtRuta, ["rev-parse", "--abbrev-ref", `${slug}@{upstream}`]).status !== 0) {
      ejecutar(wtRuta, ["branch", `--set-upstream-to=origin/${slug}`, slug]);
    }
  };

  let args;
  let despues = null;
  let aviso;
  if (hayL && hayR) {
    if (sha(L) === sha(R)) {
      args = ["worktree", "add", ruta, slug];
      aviso = `La rama '${slug}' ya está al día con origin.\n`;
      despues = asegurarUpstream;
    } else if (esAncestro(L, R)) {
      args = ["worktree", "add", ruta, slug];
      aviso = `Adelanto '${slug}' ${cuenta(`${L}..${R}`)} commits hasta origin/${slug}.\n`;
      despues = (wtRuta) => {
        ejecutar(wtRuta, ["merge", "--ff-only", `origin/${slug}`]);
        asegurarUpstream(wtRuta);
      };
    } else if (esAncestro(R, L)) {
      args = ["worktree", "add", ruta, slug];
      aviso = `'${slug}' lleva ${cuenta(`${R}..${L}`)} commits sin publicar.\n`;
      despues = asegurarUpstream;
    } else {
      process.stderr.write(
        `La rama '${slug}' divergió: local +${cuenta(`${R}..${L}`)}/−${cuenta(`${L}..${R}`)} respecto a origin/${slug}. ` +
          `No decido por ti: haz 'git rebase origin/${slug}' en un worktree, o elige otro slug.\n`,
      );
      process.exit(3);
    }
  } else if (hayR) {
    args = ["worktree", "add", "--track", "-b", slug, ruta, `origin/${slug}`];
    aviso = `Retomo origin/${slug} (${cuenta(`${base}..${R}`)} commits por delante de ${base}).\n`;
  } else if (hayL) {
    args = ["worktree", "add", ruta, slug];
    aviso = tieneOrigin
      ? `La rama '${slug}' solo existe en local (sin publicar).\n`
      : `La rama '${slug}' ya existe; la añado como worktree.\n`;
  } else {
    args = ["worktree", "add", ruta, "-b", slug, base];
    aviso = `Creo la rama '${slug}' desde '${base}'.\n`;
  }

  mkdirSync(dirWorktrees, { recursive: true });
  const realRepo = rutaReal(repo);
  const realDir = rutaReal(dirWorktrees);
  if (realDir !== realRepo && !realDir.startsWith(realRepo + "/")) {
    process.stderr.write(`Me niego: ${dirWorktrees} resuelve a ${realDir}, fuera de ${repo}.\n`);
    process.exit(1);
  }
  excluirDirWorktrees(repo);
  process.stderr.write(aviso);
  const resultado = ejecutar(repo, args);
  if (resultado.status !== 0) {
    let detalle = resultado.stderr.trim();
    if (/already checked out|already used by worktree/i.test(detalle)) {
      let actual = null;
      for (const l of ejecutar(repo, ["worktree", "list", "--porcelain"]).stdout.split("\n")) {
        if (l.startsWith("worktree ")) actual = l.slice(9);
        else if (l === `branch ${L}` && actual) {
          detalle = `la rama '${slug}' ya está en otro worktree: ${actual}\n${detalle}`;
          break;
        }
      }
    }
    process.stderr.write(`No pude crear el worktree: ${detalle}\n`);
    process.exit(1);
  }
  if (despues) despues(ruta);

  // Comodidad: enlazar node_modules, .env y .env.local del principal si existen.
  for (const nombre of ENLACES_WT) {
    const origen = join(repo, nombre);
    const destino = join(ruta, nombre);
    if (!existsSync(origen) || existsSync(destino)) continue;
    try {
      symlinkSync(origen, destino);
      process.stderr.write(`Enlazado ${nombre}.\n`);
    } catch {
      /* si falla el enlace, no abortamos */
    }
  }

  // stdout lleva SOLO la ruta, para que `cd "$(wt entrar slug)"` funcione.
  process.stdout.write(ruta + "\n");
};

const cmdAparcar = (argv) => {
  const sesiones = sesionesVivas();
  const quiereTodos = argv.includes("--todos");
  const filtro = argv.filter((a) => a !== "--todos");
  let alguno = false;
  for (const ruta of descubrirPrincipales(RAIZ_ESCANEO).sort()) {
    if (!quiereTodos && filtro.length > 0 && !filtro.includes(basename(ruta))) continue;
    const ramaDef = ramaPorDefecto(ruta);
    const ramaAct = ramaActual(ruta);
    if (ramaAct === ramaDef) continue;
    alguno = true;
    const sucio = sucioTrackeado(ruta);
    const sesion = sesionesAjenasEn(ruta, sesiones);
    if (sucio > 0) {
      process.stdout.write(`[aparcar] ${basename(ruta)}: tiene ${sucio} cambios sin commitear — no se toca.\n`);
      continue;
    }
    if (sesion.length > 0) {
      process.stdout.write(
        `[aparcar] ${basename(ruta)}: hay una sesión de agente viva (pid ${sesion.map((s) => s.pid).join(",")}) — no se toca.\n`,
      );
      continue;
    }
    const r = ejecutar(ruta, ["checkout", ramaDef]);
    if (r.status !== 0) {
      process.stdout.write(`[aparcar] ${basename(ruta)}: no pude cambiar a ${ramaDef}: ${r.stderr.trim()}\n`);
      continue;
    }
    process.stdout.write(`[aparcar] ${basename(ruta)}: ${ramaAct} → ${ramaDef}\n`);
  }
  if (!alguno) process.stdout.write("[aparcar] nada que aparcar.\n");
};

// Si el pid 1 no es init ni systemd, estamos en otro espacio de pids (un sandbox o un
// contenedor): /proc no enseña las sesiones de fuera y la regla A iría a ciegas. Ahí
// `limpiar --aplicar` se niega. WT_PRUEBA_PID1 simula el pid 1 solo para pruebas, y solo
// si WT_RAIZ está dentro de un directorio temporal.
const dentroDeTemporal = (ruta) => {
  const temporales = [tmpdir(), process.env.TMPDIR].filter(Boolean).map(rutaReal);
  const r = rutaReal(ruta);
  return temporales.some((t) => r === t || r.startsWith(t + "/"));
};

const cmdlinePid1 = () => {
  const falso = process.env.WT_PRUEBA_PID1;
  if (falso !== undefined && process.env.WT_RAIZ && dentroDeTemporal(process.env.WT_RAIZ)) return falso;
  return leerCmdline(1) || "";
};

const pidPropioEspacio = () => {
  if (!existsSync("/proc/1")) return false; // sin /proc (macOS): no hay forma de saberlo
  const exe = basename(cmdlinePid1().split(" ")[0] || "");
  return !["init", "systemd"].includes(exe);
};

const cmdLimpiar = async (argv) => {
  const aplicar = argv.includes("--aplicar");
  const filtro = argv.filter((a) => a !== "--aplicar");
  if (aplicar && pidPropioEspacio()) {
    const pid1 = cmdlinePid1().split(" ")[0] || "desconocido";
    process.stderr.write(
      `wt limpiar --aplicar: me niego. El pid 1 que veo es «${pid1}», no init ni systemd: corro ` +
        `dentro de un sandbox o un contenedor, no veo los procesos de otras sesiones y podría ` +
        `borrar un worktree en uso.\n` +
        `Lánzalo desde una terminal normal del sistema. (Sin --aplicar sí funciona aquí.)\n`,
    );
    process.exitCode = 3;
    return;
  }
  const reposFiltro = filtro.length > 0 && !filtro.includes("--todos") ? filtro : null;
  const datos = await listarTodo({ red: true, repos: reposFiltro });
  const candidatos = [];
  const noQuitables = [];
  for (const r of datos.repos) {
    if (reposFiltro && !reposFiltro.includes(r.nombre)) continue;
    for (const a of r.arboles) {
      if (a.quitable) candidatos.push({ repo: r.nombre, repoRuta: r.ruta, ruta: a.ruta, rama: a.etiqueta, suelto: a.suelto });
      else noQuitables.push({ repo: r.nombre, rama: a.etiqueta, motivos: motivosNoQuitable(a) });
    }
  }
  if (noQuitables.length > 0) {
    process.stdout.write("Se quedan:\n");
    for (const n of noQuitables) {
      process.stdout.write(`  [no] ${n.repo}/${n.rama.padEnd(34)} → ${n.motivos.join("; ") || "motivo desconocido"}\n`);
    }
    process.stdout.write("\n");
  }
  if (candidatos.length === 0) {
    process.stdout.write("Nada que quitar.\n");
    return;
  }
  process.stdout.write(`Quitables (${candidatos.length}):\n`);
  for (const c of candidatos) process.stdout.write(`  [sí] ${c.repo}/${c.rama.padEnd(34)} → ${c.ruta}\n`);
  if (!aplicar) {
    process.stdout.write(`\nNo se ha quitado nada. Usa \`wt limpiar --aplicar\` para quitarlos.\n`);
    return;
  }
  // `git worktree remove --force` borra la carpeta; la rama sobrevive. De más profundo a
  // menos, y desde el repo principal (el árbol a quitar puede ser el cwd).
  const ordenados = [...candidatos].sort((x, y) => y.ruta.length - x.ruta.length);
  for (const c of ordenados) {
    const r = ejecutar(c.repoRuta, ["worktree", "remove", "--force", c.ruta], { timeout: 30000 });
    if (r.status !== 0) {
      const motivo = r.stderr.trim() || r.error || `git salió con status ${r.status}`;
      process.stderr.write(`No pude quitar ${c.ruta}: ${motivo}\n`);
      continue;
    }
    const nota = c.suelto ? "sin rama; su commit sigue en otra rama" : "la rama sigue ahí";
    process.stdout.write(`[fuera] ${c.repo}/${c.rama} (${nota})\n`);
  }
  for (const r of datos.repos) ejecutar(r.ruta, ["worktree", "prune"]);
};

// Pensado para un hook "antes de editar": ¿hay otra sesión de agente viva en el árbol
// de este fichero y el fichero está trackeado? `peligro: true` = mejor parar.
const cmdVigilar = (argv) => {
  const json = argv.includes("--json");
  const ruta = argv.filter((a) => a !== "--json")[0];
  if (!ruta) {
    process.stderr.write("Falta la ruta: wt vigilar <ruta> [--json]\n");
    process.exit(1);
  }
  const rAbs = resolve(ruta);
  const arbol = arbolDe(rAbs);
  if (!arbol) {
    const salida = { peligro: false, arbol: null, pids: [], arneses: [], trackeado: false, motivo: "fuera de cualquier repo" };
    process.stdout.write(json ? JSON.stringify(salida) + "\n" : `[vigilar] ${ruta}: no está dentro de un repo.\n`);
    return;
  }
  const ajenas = sesionesAjenasEn(arbol, sesionesVivas());
  const pids = ajenas.map((s) => s.pid);
  const arneses = arnesesDe(ajenas);
  // Si la ruta es la raíz del árbol, la pregunta es «¿hay algo trackeado?» (pathspec ".").
  let trackeado = false;
  if (callarFallo(() => lstatSync(rAbs), null)) {
    const rel = relative(arbol, rAbs);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      trackeado = ejecutar(arbol, ["ls-files", "--error-unmatch", "--", rel === "" ? "." : rel]).status === 0;
    }
  }
  let motivo;
  if (pids.length > 0 && trackeado) motivo = "otra sesión de agente viva en este árbol";
  else if (pids.length > 0) motivo = "otra sesión de agente viva en este árbol (el fichero no está trackeado)";
  else if (trackeado) motivo = "fichero trackeado, sin sesión ajena";
  else motivo = "fichero no trackeado, sin sesión ajena";
  const peligro = pids.length > 0 && trackeado;
  const salida = { peligro, arbol, pids, arneses, trackeado, motivo };
  if (json) process.stdout.write(JSON.stringify(salida) + "\n");
  else {
    const arnesTxt = arneses.length ? ` arneses=${arneses.join(",")}` : "";
    process.stdout.write(
      `[vigilar] ${ruta}: peligro=${peligro} pids=${pids.length ? pids.join(",") : "—"} trackeado=${trackeado} (${motivo})${arnesTxt}\n`,
    );
  }
};

// --- entrada principal --------------------------------------------------

const SIEMPRE_CERO = new Set(["estado", "vigilar"]);

const main = () => {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  try {
    switch (sub) {
      case "estado":
        cmdEstado(argv.slice(1)).catch(() => process.exit(0));
        break;
      case "entrar":
        cmdEntrar(argv.slice(1));
        break;
      case "aparcar":
        cmdAparcar(argv.slice(1));
        break;
      case "limpiar":
        cmdLimpiar(argv.slice(1)).catch((err) => {
          process.stderr.write(`wt: error inesperado: ${err?.message || err}\n`);
          process.exit(1);
        });
        break;
      case "vigilar":
        cmdVigilar(argv.slice(1));
        break;
      case "--version":
      case "-v":
        process.stdout.write(VERSION + "\n");
        break;
      case "ayuda":
      case "help":
      case "--help":
      case "-h":
      case undefined:
        process.stdout.write(AYUDA);
        break;
      default:
        process.stderr.write(`Subcomando desconocido: ${sub}\n\n`);
        process.stdout.write(AYUDA);
        process.exit(1);
    }
  } catch (err) {
    if (SIEMPRE_CERO.has(sub)) process.exit(0);
    process.stderr.write(`wt: error inesperado: ${err?.message || err}\n`);
    process.exit(1);
  }
};

main();
