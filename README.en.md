# wt — one worktree per agent

[Castellano](README.md) · **English**

> The program speaks Spanish: its messages and its subcommands (`entrar`, `estado`,
> `limpiar`, `vigilar`, `aparcar`) are in Spanish. This page explains all of them, and
> the outputs below are shown exactly as `wt` prints them.

## The problem

Put two agents to work on the same repo — or one agent while you edit code yourself —
and they share the same folder. One switches branches, another runs `git stash`, a third
fires off `git checkout -- .`, and someone's uncommitted work is gone. No error, no
warning: it just isn't there any more.

`git worktree` fixes this (each one gets its own folder and its own branch), but by hand
it's a chore: you have to remember to branch off the right base, and a week later you
have twenty folders and no idea which ones are safe to delete.

## The solution

`wt` is a single Node file with no dependencies and five commands:

| Command | What it does |
|---|---|
| `wt entrar <slug> [repo]` | *entrar* = "enter". Creates (or reopens) the `<slug>` worktree in `.worktrees/<slug>` on a branch of the same name that **always** starts from the default branch (`origin/main`, after a `fetch`). It prints only the path, so you can run `cd "$(wt entrar x)"`. |
| `wt estado` | *estado* = "status". Lists the repos under the current folder and their worktrees: commits ahead, whether they're pushed, uncommitted changes and whether they can be removed. |
| `wt limpiar [--aplicar]` | *limpiar* = "clean up". Shows which worktrees are dead and why each of the others stays. It only deletes with `--aplicar` ("apply"), and it **never deletes branches**. |
| `wt vigilar <ruta>` | *vigilar* = "watch". Tells you whether another agent session is alive in the working tree of that file (meant to be called from a hook). |
| `wt aparcar` | *aparcar* = "park". Puts the main working trees back on their default branch, if they're clean. |

A worktree is **not** removed if it has uncommitted changes, unpushed commits, new
untracked files, a process or an agent session using the folder as its working
directory, activity in the last 2 hours, or if any git query fails or can't be answered
(for example, when the default branch can't be determined: an `origin/HEAD` pointing to
a branch that doesn't exist, or a main working tree with a detached HEAD). When in
doubt, it stays. "Pushed" means the branch exists on `origin` and contains the
worktree's latest commit: `wt` checks the local copy of `origin` (from the last
`fetch`) and only asks the remote if the branch isn't there. A worktree with a detached
HEAD is only removed if its commit is on some branch, local or on `origin`.

`wt limpiar` looks at **every** worktree of each repo, not only the ones `wt entrar`
created: also those made by other tools or by hand with `git worktree add`. The rules
above apply to all of them.

`wt entrar` refuses if `.worktrees` (or `WT_DIR`) is a symbolic link or falls outside
the repo: the worktree would end up written somewhere else.

Two things do go away with the folder when it's removed: files git ignores (`dist/`, a
`.env` of its own that isn't the link created by `wt entrar`…) and anything untracked
inside `.claude/`, which `wt` treats as agent state rather than work.

## How it works

- A single file, `wt.mjs`, using only Node's built-in modules and the system `git`.
- It looks for repos under the current folder (or `WT_RAIZ`) and, to find out whether
  someone is using a worktree, reads each process's working directory and executable
  from `/proc`.
- `wt entrar` adds `/.worktrees/` to `.git/info/exclude` and symlinks `node_modules`,
  `.env` and `.env.local` from the main repo into the new worktree, if they exist. The
  worktree shares those files with the main repo.
- `wt vigilar` is meant to be called from the agent's hook: it treats the caller's whole
  process chain as "its own", so if you run it by hand from a terminal it may report
  `peligro=false` (*peligro* = "danger") even when a session is alive in the worktree.
  `wt estado` and `wt limpiar` do see any process inside the worktree.

## Installation

You need Node 18 or later and git 2.17 or later. It works on Linux and WSL; on macOS
everything works except process detection (there's no `/proc`).

```bash
git clone https://github.com/AdriaMG98/wt.git
mkdir -p ~/.local/bin
install -m 755 wt/wt.mjs ~/.local/bin/wt
wt --version      # 1.0.0
```

If `wt` isn't found, add `~/.local/bin` to your `PATH`.

## Usage

Inside any repo:

```bash
cd "$(wt entrar arreglo-login)"   # new folder and branch, from origin/main
# ... work, commit, push ...
cd -
wt estado                          # what's open
wt limpiar                         # what can be removed (deletes nothing)
wt limpiar --aplicar               # removes it (the branch stays)
```

To have an agent do this on its own, put this in its instructions file (`CLAUDE.md`,
`AGENTS.md`…):

```markdown
Before touching a repo's code, work in your own worktree:
`cd "$(wt entrar <task-slug>)"` and do all the work there.
Don't checkout, stash or reset in the main working tree.
```

## Demo

Real output of [`demo/demo.sh`](demo/demo.sh), which creates a toy repo with its own
remote in `/tmp/wt-demo` (you can run it yourself). Along the way, one agent commits in
`arreglo-carrito` ("fix-cart") and another leaves a new file in `nueva-portada`
("new-homepage"); lines starting with `#` come from the script, not from `wt`.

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

A quick key to the output: *se queda* = "stays", *quitable(s)* = "removable", *sucio* =
"dirty", *pub* / `---` = pushed / not pushed, *sin trackear* = "untracked", *sin
publicar* = "not pushed", *actividad reciente* = "recent activity", *[fuera]* = "removed",
*la rama sigue ahí* = "the branch is still there".

(Before the second `wt limpiar`, the script pushes the branch and sets
`WT_LIMPIAR_RECIENTE_MIN=0`; otherwise the "recent activity" rule would protect both
worktrees for two hours.)

With an agent session alive inside a worktree, `wt limpiar` sees it and leaves the
worktree alone. Real output, with a process called `claude` started with `setsid -f`
from inside `nueva-portada` (the pid and the path will differ on your machine):

```text
$ wt limpiar
Se quedan:
  [no] tienda/nueva-portada                      → 1 cambios sin commitear; sesión de agente dentro (claude pid 9); proceso dentro (pid 9: node /tmp/wt-demo/bin/claude)
```

The "proceso dentro" ("process inside") reason always shows up. "Sesión de agente
dentro" ("agent session inside") and `wt vigilar` (`peligro=true … arneses=claude`) depend
on that session not hanging off the same process chain as whoever is asking: from
another agent's hook it's visible; by hand from your terminal it may not be (see "How it
works"). This output was captured from inside an agent session.

## From a sandbox or a container

If `wt` runs inside a sandbox or a container (pid 1 is neither `init` nor `systemd`), it
can't see the processes outside and can't tell whether another session is using a
worktree. That's why `wt limpiar --aplicar` refuses to run there (exit code 3) and asks
you to run it from a normal terminal. `wt estado` and `wt limpiar` without `--aplicar`
do work.

## Environment variables

| Variable | Default | What for |
|---|---|---|
| `WT_RAIZ` | the current folder | Where to look for repos (`estado`, `limpiar`, `aparcar`, and `entrar` by name). |
| `WT_PROFUNDIDAD` | `6` | How many levels down to search for repos. |
| `WT_DIR` | `.worktrees` | Folder for the worktrees inside each repo. `wt entrar` adds it to `.git/info/exclude`. |
| `WT_ARNESES` | — | Extra executable names that count as an agent session (`a,b`). It already recognises `claude`, `codex`, `opencode`, `gemini`, `aider` and `hermes`. |
| `WT_SIN_FETCH` | — | With `1`, `entrar` doesn't `fetch` before creating the branch. |
| `WT_LIMPIAR_RECIENTE_MIN` | `120` | Minutes a freshly created worktree, or one with new commits, stays protected. `0` turns it off. |

## Check the installation

In a temporary folder, without touching any real repo:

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
# (nothing removed; the message is in Spanish) No se ha quitado nada. Usa `wt limpiar --aplicar` para quitarlos.
git status --short
# (sin salida)
```

Delete the temp folder with `rm -rf "$T"`.

Rather have your agent install it? A step-by-step guide for Claude Code, Codex and other agents is coming soon at [adriamartinez.es](https://adriamartinez.es).

## License

MIT. See [LICENSE](LICENSE). Made by Adrià Martínez.
