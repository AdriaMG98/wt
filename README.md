# wt — un worktree por agente

**Castellano** · [English](README.en.md)

## El problema

Pones a dos agentes a trabajar en el mismo repo —o a un agente mientras tú tocas
código— y comparten la misma carpeta. Uno cambia de rama, el otro hace `git stash`,
un tercero lanza `git checkout -- .` y el trabajo sin commitear de alguien desaparece.
No hay error ni aviso: simplemente ya no está.

Los `git worktree` lo arreglan (cada uno en su carpeta, con su rama), pero a mano son
incómodos: hay que acordarse de crear la rama desde la buena, y al cabo de una semana
tienes veinte carpetas sin saber cuáles se pueden borrar.

## La solución

`wt` es un único fichero de Node, sin dependencias, con cinco órdenes:

| Orden | Qué hace |
|---|---|
| `wt entrar <slug> [repo]` | Crea (o reabre) el worktree `<slug>` en `.worktrees/<slug>` con una rama del mismo nombre que sale **siempre** de la rama por defecto (`origin/main` tras un `fetch`). Imprime solo la ruta, para hacer `cd "$(wt entrar x)"`. |
| `wt estado` | Lista los repos bajo la carpeta actual y sus worktrees: commits por delante, si están publicados, cambios sin commitear y si se pueden quitar. |
| `wt limpiar [--aplicar]` | Enseña qué worktrees están muertos y por qué se queda cada uno. Solo borra con `--aplicar`, y **nunca borra ramas**. |
| `wt vigilar <ruta>` | Dice si hay otra sesión de agente viva en el árbol de ese fichero (para usarlo desde un hook). |
| `wt aparcar` | Devuelve los árboles principales a su rama por defecto, si están limpios. |

Un worktree **no** se quita si tiene cambios sin commitear, commits sin publicar,
ficheros nuevos sin trackear, un proceso o una sesión de agente con la carpeta como
directorio de trabajo, actividad en las últimas 2 horas, o si cualquier consulta a git
falla o no se puede responder (por ejemplo, si no se sabe cuál es la rama por defecto:
un `origin/HEAD` que apunta a una rama que no existe, o un árbol principal con el HEAD
suelto). En la duda, se queda. «Publicado» quiere decir que la rama está en `origin` y
contiene el último commit del worktree: se mira la copia local de `origin` (la del
último `fetch`) y solo si la rama no está ahí se pregunta al remoto. Un worktree con el
HEAD suelto solo se quita si su commit está en alguna rama, local o de `origin`.

`wt limpiar` mira **todos** los worktrees de cada repo, no solo los que creó
`wt entrar`: también los de otras herramientas o los creados a mano con
`git worktree add`. Las reglas de arriba valen igual para todos.

`wt entrar` se niega si `.worktrees` (o `WT_DIR`) es un enlace simbólico o queda fuera
del repo: el worktree acabaría escrito en otro sitio.

Dos cosas sí se van con la carpeta cuando se quita: los ficheros que git ignora
(`dist/`, un `.env` propio que no sea el enlace de `wt entrar`…) y lo que haya sin
trackear dentro de `.claude/`, que `wt` trata como estado del agente y no como trabajo.

## Cómo funciona

- Un único fichero, `wt.mjs`, que solo usa módulos de Node y el `git` del sistema.
- Busca repos bajo la carpeta actual (o `WT_RAIZ`) y, para saber si alguien usa un
  worktree, lee en `/proc` el directorio de trabajo y el ejecutable de cada proceso.
- `wt entrar` añade `/.worktrees/` a `.git/info/exclude` y enlaza (symlink)
  `node_modules`, `.env` y `.env.local` del repo principal dentro del worktree nuevo,
  si existen. El worktree comparte esos ficheros con el principal.
- `wt vigilar` está pensado para llamarse desde el hook del agente: toma como «propia»
  toda la cadena de procesos de quien lo llama, así que lanzado a mano desde una
  terminal puede dar `peligro=false` aunque haya una sesión viva en el worktree.
  `wt estado` y `wt limpiar` sí ven cualquier proceso dentro del worktree.

## Instalación

Necesitas Node 18 o superior y git 2.17 o superior. Funciona en Linux y WSL; en macOS
funciona todo menos la detección de procesos (no hay `/proc`).

```bash
git clone https://github.com/AdriaMG98/wt.git
mkdir -p ~/.local/bin
install -m 755 wt/wt.mjs ~/.local/bin/wt
wt --version      # 1.0.0
```

Si `wt` no se encuentra, añade `~/.local/bin` a tu `PATH`.

## Cómo se usa

Dentro de cualquier repo:

```bash
cd "$(wt entrar arreglo-login)"   # carpeta y rama nuevas, desde origin/main
# ... trabajas, commiteas, haces push ...
cd -
wt estado                          # qué hay abierto
wt limpiar                         # qué se puede quitar (no borra nada)
wt limpiar --aplicar               # lo quita (la rama se queda)
```

Para que un agente lo haga solo, pon esto en su fichero de instrucciones
(`CLAUDE.md`, `AGENTS.md`…):

```markdown
Antes de tocar código de un repo, trabaja en tu propio worktree:
`cd "$(wt entrar <slug-de-la-tarea>)"` y haz ahí todo el trabajo.
No hagas checkout, stash ni reset en el árbol principal.
```

## Demostración

Salida real de [`demo/demo.sh`](demo/demo.sh), que crea un repo de juguete con su remoto
en `/tmp/wt-demo` (puedes ejecutarlo tú). Entre medias, un agente commitea en
`arreglo-carrito` y otro deja un fichero nuevo en `nueva-portada`; las líneas que
empiezan por `#` son del guion, no de `wt`.

```text
$ wt estado
Worktrees bajo /tmp/wt-demo/tienda (profundidad ≤ 6):

▸ tienda  (/tmp/wt-demo/tienda)
  defecto=main  actual=main  sucio=0
  (sin worktrees)

Resumen: 0 worktrees · 0 quitables · 0 con sesión ajena · 0 repos fuera de su rama por defecto.

$ cd "$(wt entrar arreglo-carrito)"
Añadido /.worktrees/ a .git/info/exclude.
Creo la rama 'arreglo-carrito' desde 'origin/main'.
/tmp/wt-demo/tienda/.worktrees/arreglo-carrito

$ wt entrar nueva-portada
Creo la rama 'nueva-portada' desde 'origin/main'.
/tmp/wt-demo/tienda/.worktrees/nueva-portada

$ git status --short
# (sin salida: la carpeta .worktrees está excluida)

$ wt estado
Worktrees bajo /tmp/wt-demo/tienda (profundidad ≤ 6):

▸ tienda  (/tmp/wt-demo/tienda)
  defecto=main  actual=main  sucio=0
  · arreglo-carrito                     +  1  ---  sucio:0  se queda
  · nueva-portada                       +  0  ---  sucio:0  se queda

Resumen: 2 worktrees · 0 quitables · 0 con sesión ajena · 0 repos fuera de su rama por defecto.

$ wt limpiar
Se quedan:
  [no] tienda/arreglo-carrito                    → 1 commits sin publicar; actividad reciente (hace 0 min)
  [no] tienda/nueva-portada                      → actividad reciente (hace 0 min); 1 ficheros sin trackear

Nada que quitar.

$ wt limpiar   # arreglo-carrito ya está publicado
Se quedan:
  [no] tienda/nueva-portada                      → 1 ficheros sin trackear

Quitables (1):
  [sí] tienda/arreglo-carrito                    → /tmp/wt-demo/tienda/.worktrees/arreglo-carrito

No se ha quitado nada. Usa `wt limpiar --aplicar` para quitarlos.

$ wt limpiar --aplicar
Se quedan:
  [no] tienda/nueva-portada                      → 1 ficheros sin trackear

Quitables (1):
  [sí] tienda/arreglo-carrito                    → /tmp/wt-demo/tienda/.worktrees/arreglo-carrito
[fuera] tienda/arreglo-carrito (la rama sigue ahí)
# (código de salida: 0)

$ git branch
  arreglo-carrito
* main
+ nueva-portada

$ wt estado
Worktrees bajo /tmp/wt-demo/tienda (profundidad ≤ 6):

▸ tienda  (/tmp/wt-demo/tienda)
  defecto=main  actual=main  sucio=0
  · nueva-portada                       +  0  ---  sucio:0  se queda

Resumen: 1 worktrees · 0 quitables · 0 con sesión ajena · 0 repos fuera de su rama por defecto.
```

(Antes del segundo `wt limpiar` el guion publica la rama y pone
`WT_LIMPIAR_RECIENTE_MIN=0`; si no, la regla de «actividad reciente» protege los dos
worktrees durante dos horas.)

Con una sesión de agente viva dentro de un worktree, `wt limpiar` la ve y no lo toca.
Salida real, con un proceso llamado `claude` lanzado con `setsid -f` desde dentro de
`nueva-portada` (el pid y la ruta cambiarán en tu máquina):

```text
$ wt limpiar
Se quedan:
  [no] tienda/nueva-portada                      → 1 cambios sin commitear; sesión de agente dentro (claude pid 9); proceso dentro (pid 9: node /tmp/wt-demo/bin/claude)
```

El motivo «proceso dentro» sale siempre. «Sesión de agente dentro» y `wt vigilar`
(`peligro=true … arneses=claude`) dependen de que esa sesión no cuelgue de la misma
cadena de procesos que quien pregunta: desde el hook de otro agente se ve; a mano desde
tu terminal puede no verse (ver «Cómo funciona»). Esta salida se obtuvo desde la sesión
de un agente.

## Desde un sandbox o un contenedor

Si `wt` corre dentro de un sandbox o un contenedor (el pid 1 no es `init` ni
`systemd`), no ve los procesos de fuera y no puede saber si otra sesión está usando un
worktree. Por eso `wt limpiar --aplicar` se niega ahí (código de salida 3) y te pide
lanzarlo desde una terminal normal. `wt estado` y `wt limpiar` sin `--aplicar` sí
funcionan.

## Variables de entorno

| Variable | Por defecto | Para qué |
|---|---|---|
| `WT_RAIZ` | la carpeta actual | Dónde buscar repos (`estado`, `limpiar`, `aparcar`, y `entrar` por nombre). |
| `WT_PROFUNDIDAD` | `6` | Cuántos niveles bajar buscando repos. |
| `WT_DIR` | `.worktrees` | Carpeta de los worktrees dentro de cada repo. `wt entrar` la añade a `.git/info/exclude`. |
| `WT_ARNESES` | — | Nombres de ejecutable extra que cuentan como sesión de agente (`a,b`). Ya reconoce `claude`, `codex`, `opencode`, `gemini`, `aider` y `hermes`. |
| `WT_SIN_FETCH` | — | Con `1`, `entrar` no hace `fetch` antes de crear la rama. |
| `WT_LIMPIAR_RECIENTE_MIN` | `120` | Minutos que un worktree recién creado o con commits nuevos queda protegido. `0` lo desactiva. |

## Comprobar la instalación

En una carpeta temporal, sin tocar ningún repo de verdad:

```bash
wt --version
# 1.0.0
T=$(mktemp -d) && cd "$T"
git init -q -b main prueba && cd prueba
git -c user.name=prueba -c user.email=prueba@example.com commit -q --allow-empty -m inicio
wt entrar mi-tarea
# stdout: <T>/prueba/.worktrees/mi-tarea
wt estado
# ... · mi-tarea   +  0  ---  sucio:0  se queda
WT_LIMPIAR_RECIENTE_MIN=0 wt limpiar
# No se ha quitado nada. Usa `wt limpiar --aplicar` para quitarlos.
git status --short
# (sin salida)
```

Borra la carpeta temporal con `rm -rf "$T"`.

¿Prefieres que lo instale tu agente? En [adriamartinez.es](https://adriamartinez.es) hay una guía paso a paso para Claude Code, Codex y otros agentes (próximamente).

## Licencia

MIT. Ver [LICENSE](LICENSE). Hecho por Adrià Martínez.
