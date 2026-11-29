#!/usr/bin/env bash
# Demostración reproducible de wt: crea un repo de juguete con su remoto en
# una carpeta temporal y pasa por entrar → estado → limpiar → limpiar --aplicar.
#
# Uso:  bash demo/demo.sh [ruta-a-wt.mjs] [carpeta-de-la-demo]
# Por defecto usa el wt.mjs de este repo y /tmp/wt-demo (la borra y la rehace).
# Con un HOME y una configuración de git vacíos, para que tus hooks globales
# de git no se mezclen en el resultado.
set -u
AQUI=$(cd "$(dirname "$0")" && pwd)
WT="node ${1:-$AQUI/../wt.mjs}"
D=${2:-/tmp/wt-demo}
# Solo se borra una carpeta que no existe o que es de una demo anterior.
if [ -e "$D" ] && [ ! -d "$D/origen.git" ]; then
  echo "$D ya existe y no es de una demo anterior de wt: elige otra carpeta." >&2; exit 1
fi
rm -rf "$D"; mkdir -p "$D/home"; cd "$D" || exit 1
export HOME="$D/home" GIT_CONFIG_GLOBAL="$D/home/.gitconfig" GIT_CONFIG_NOSYSTEM=1
touch "$GIT_CONFIG_GLOBAL"
git init -q --bare -b main origen.git
git clone -q origen.git tienda 2>/dev/null; cd tienda
git config user.name demo; git config user.email demo@example.com
echo "carrito v1" > carrito.txt; git add .; git commit -qm "primer commit"; git push -q -u origin main 2>/dev/null
p(){ echo; echo "\$ $*"; }

p wt estado;                           $WT estado
p 'cd "$(wt entrar arreglo-carrito)"'; A=$($WT entrar arreglo-carrito); echo "$A"
p wt entrar nueva-portada;             B=$($WT entrar nueva-portada); echo "$B"
# Un agente commitea en arreglo-carrito; otro deja un fichero nuevo en nueva-portada.
( cd "$A"; echo "carrito v2" > carrito.txt; git commit -qam "arreglo del carrito" )
( cd "$B"; echo "borrador" > portada.html )
p git status --short;                  git status --short; echo "# (sin salida: la carpeta .worktrees está excluida)"
p wt estado;                           $WT estado
p wt limpiar;                          $WT limpiar
# Se publica la rama y se desactiva la regla de «actividad reciente» (120 min por defecto).
export WT_LIMPIAR_RECIENTE_MIN=0
( cd "$A"; git push -q -u origin arreglo-carrito 2>/dev/null )
p 'wt limpiar   # arreglo-carrito ya está publicado'; $WT limpiar
p wt limpiar --aplicar;                $WT limpiar --aplicar; echo "# (código de salida: $?)"
p git branch;                          git branch
p wt estado;                           $WT estado
