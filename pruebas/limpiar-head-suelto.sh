#!/usr/bin/env bash
# Prueba de `wt limpiar --aplicar` con HEAD suelto: nunca borra un worktree cuyo commit
# no está en ninguna rama, aunque git no sepa cuál es la rama por defecto.
#
# Monta repos de usar y tirar en $TMPDIR (nunca toca repos reales) y reproduce:
#   1. caso normal: el suelto con commit propio se queda; el suelto contenido en main
#      y la rama limpia y publicada se van;
#   2. renombrado master→main a medias: origin/HEAD apunta a origin/main, que no existe;
#   3. origin/HEAD apunta a una rama sin copia local (origin/trunk);
#   4. árbol principal con HEAD suelto y sin main/master (la «rama por defecto» sale HEAD);
#   5. `wt entrar` con `.worktrees` como enlace simbólico: se niega y no escribe fuera.
#
# Uso: pruebas/limpiar-head-suelto.sh            (prueba ../wt.mjs)
#      WT=/ruta/a/otro/wt.mjs pruebas/limpiar-head-suelto.sh
# Sale con 0 si todo pasa y con 1 si algo falla.

set -u
DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
WT=${WT:-$DIR/../wt.mjs}
S=$(mktemp -d "${TMPDIR:-/tmp}/wt-prueba.XXXXXX")
trap 'rm -rf "$S"' EXIT

export WT_RAIZ=$S/raiz
export WT_PRUEBA_PID1=/sbin/init   # simula estar fuera de un sandbox (solo vale en un temporal)
export WT_LIMPIAR_RECIENTE_MIN=0   # los worktrees recién creados cuentan como viejos
export WT_SIN_FETCH=1
export GIT_CONFIG_NOSYSTEM=1
unset GIT_CONFIG_GLOBAL
export HOME=$S/home
mkdir -p "$WT_RAIZ" "$HOME"
git config --global user.email prueba@local
git config --global user.name prueba
git config --global init.defaultBranch main

ok=0; ko=0
comprobar() { # nombre, esperado, obtenido
  if [ "$2" = "$3" ]; then ok=$((ok+1)); echo "  OK    $1"
  else ko=$((ko+1)); echo "  FALLO $1 (esperado: $2, obtenido: $3)"; fi
}
existe() { [ -d "$1" ] && echo sigue || echo borrado; }

# repo con un commit y un origin desnudo; rama inicial $2
montar() {
  git init -q -b "$2" "$1"
  echo hola > "$1/f.txt"
  git -C "$1" add -A && git -C "$1" commit -qm init
  git init -q --bare "$S/origenes/$(basename "$1").git"
  git -C "$1" remote add origin "$S/origenes/$(basename "$1").git"
  git -C "$1" push -q -u origin "$2" 2>/dev/null
}
# worktree con HEAD suelto en $3 (repo, carpeta, commit)
suelto() { git -C "$1" worktree add -q --detach "$2" "$3" 2>/dev/null; }
# commit propio dentro del worktree: no está en ninguna rama
propio() { echo "$2" > "$1/propio.txt"; git -C "$1" add -A; git -C "$1" commit -qm "$2"; }

# 1. normal
R1=$WT_RAIZ/normal; montar "$R1" main
suelto "$R1" "$R1/.worktrees/huerfano" main;   propio "$R1/.worktrees/huerfano" a
suelto "$R1" "$R1/.worktrees/contenido" main
git -C "$R1" worktree add -q -b limpia "$R1/.worktrees/limpia" main 2>/dev/null
git -C "$R1/.worktrees/limpia" push -q -u origin limpia 2>/dev/null

# 2. renombrado a medias: local y origin tienen master; origin/HEAD dice main
R2=$WT_RAIZ/renombrado; montar "$R2" master
git -C "$R2" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
suelto "$R2" "$R2/.worktrees/huerfano" master; propio "$R2/.worktrees/huerfano" b

# 3. origin/HEAD → origin/trunk, sin trunk local
R3=$WT_RAIZ/origenhead; montar "$R3" trunk
git -C "$R3" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/trunk
git -C "$R3" branch -q -m trunk otra
suelto "$R3" "$R3/.worktrees/huerfano" otra;   propio "$R3/.worktrees/huerfano" c
suelto "$R3" "$R3/.worktrees/contenido" origin/trunk

# 4. principal suelto, sin main ni master, sin remoto
R4=$WT_RAIZ/principalsuelto
git init -q -b desarrollo "$R4"; echo hola > "$R4/f.txt"
git -C "$R4" add -A && git -C "$R4" commit -qm init
git -C "$R4" checkout -q --detach
suelto "$R4" "$R4/.worktrees/huerfano" desarrollo; propio "$R4/.worktrees/huerfano" d

# Ningún .worktrees debe verse como «sin trackear» en su principal.
for r in "$R1" "$R2" "$R3" "$R4"; do echo ".worktrees/" >> "$r/.git/info/exclude"; done

echo "== wt limpiar --aplicar ($WT)"
SAL=$(node "$WT" limpiar --aplicar 2>&1)
echo "$SAL" | sed 's/^/     | /'

echo "== resultados"
comprobar "1. normal: suelto con commit propio se queda"      sigue   "$(existe "$R1/.worktrees/huerfano")"
comprobar "1. normal: suelto contenido en main se quita"      borrado "$(existe "$R1/.worktrees/contenido")"
comprobar "1. normal: rama limpia y publicada se quita"       borrado "$(existe "$R1/.worktrees/limpia")"
comprobar "1. normal: la rama 'limpia' sigue existiendo"      si "$(git -C "$R1" rev-parse -q --verify refs/heads/limpia >/dev/null && echo si || echo no)"
comprobar "2. renombrado a medias: suelto con commit se queda" sigue  "$(existe "$R2/.worktrees/huerfano")"
comprobar "3. origin/HEAD sin copia local: suelto con commit se queda" sigue "$(existe "$R3/.worktrees/huerfano")"
comprobar "3. origin/HEAD sin copia local: suelto en origin/trunk se quita" borrado "$(existe "$R3/.worktrees/contenido")"
comprobar "4. principal suelto: suelto con commit se queda"   sigue   "$(existe "$R4/.worktrees/huerfano")"
comprobar "mensaje: el suelto quitado no dice «la rama sigue ahí»" no \
  "$(echo "$SAL" | grep -F '[fuera] normal/(HEAD suelto' | grep -qF 'la rama sigue' && echo si || echo no)"

echo "== wt entrar con .worktrees como enlace simbólico"
R5=$WT_RAIZ/enlace; git init -q -b main "$R5"; echo hola > "$R5/f.txt"
git -C "$R5" add -A && git -C "$R5" commit -qm init
mkdir -p "$S/fuera"; ln -s "$S/fuera" "$R5/.worktrees"
node "$WT" entrar x "$R5" >/dev/null 2>&1; CODIGO=$?
comprobar "5. entrar con .worktrees enlace: sale con error"   1  "$CODIGO"
comprobar "5. entrar con .worktrees enlace: no escribe fuera" 0  "$(ls -A "$S/fuera" | wc -l | tr -d ' ')"

echo "RESULTADO: $ok OK / $ko FALLO"
[ "$ko" -eq 0 ]
