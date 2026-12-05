# Maintaining refAInery NOC

After changing the running NOC application, run `npm test`, then restart
`refainery-noc.service` with `systemctl --user restart` and verify the service
and changed endpoint. For a protocol change, restart its paired headless FLOOR
on the matching version too. Follow FLOOR's restart instructions for changes to
its running application: check for active work and defer a restart until idle
unless the user explicitly authorizes interruption. A restart is not a cutover;
leave service modes and production routing unchanged unless requested.
