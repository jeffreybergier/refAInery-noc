# Maintaining refAInery NOC

After changing the running NOC application, run `npm test`, then restart
`refainery-noc.service` with `systemctl --user restart` and verify the service
and changed endpoint. The unit pins `WorkingDirectory` to the main checkout,
so a restart issued from a worktree runs that code and not your change; verify
worktree changes with `npm test` instead (see `../AGENTS.md`). For a protocol change, restart its paired headless FLOOR
on the matching version too. Follow FLOOR's restart instructions for changes to
its running application: check for active work and defer a restart until idle
unless the user explicitly authorizes interruption. A restart is not a cutover;
leave service modes and production routing unchanged unless requested.
