{
  pkgs,
  server,
  web,
}: let
  inherit (pkgs.lib) getExe;
  trace = "${pkgs.strace}/bin/strace -ff -s 256 -v -e trace=%network,io_uring_setup";
  inspect = "${pkgs.python3}/bin/python ${./zero-egress.py}";
in
  pkgs.testers.runNixOSTest {
    name = "canicode-zero-egress";
    nodes.machine = {
      virtualisation.vlans = [];
      virtualisation.qemu.networkingOptions = pkgs.lib.mkForce ["-nic none"];
      system.extraDependencies = [pkgs.python3 pkgs.curl web ./zero-egress.py];
      systemd.services.canicode = {
        path = [pkgs.coreutils];
        environment.HOME = "/var/lib/canicode";
        serviceConfig = {
          DynamicUser = true;
          StateDirectory = "canicode";
          # systemd expands %n to the unit name even inside strace's %network selector.
          ExecStart = "${pkgs.lib.replaceStrings ["%"] ["%%"] trace} -o /var/lib/canicode/server ${getExe server} serve --host 127.0.0.1 --port 49152 --base-dir /var/lib/canicode/state --no-startup-pairing";
        };
      };
    };
    testScript = ''
      machine.start()
      machine.wait_for_unit("multi-user.target")
      machine.fail("ip route get 192.0.2.1")
      machine.succeed("${trace} -o /tmp/control ${pkgs.python3}/bin/python -c 'import errno,socket; assert socket.socket().connect_ex((\"192.0.2.1\",443)) == errno.ENETUNREACH'")
      machine.succeed("${inspect} /tmp/control --calibrate")
      assert "non-loopback egress" in machine.fail("${inspect} /tmp/control 2>&1")
      machine.succeed("systemctl start canicode")
      machine.wait_for_open_port(49152, addr="127.0.0.1", timeout=60)
      machine.succeed("${pkgs.curl}/bin/curl -fsS http://127.0.0.1:49152/ -o /tmp/index && cmp /tmp/index ${web}/index.html")
      machine.succeed("systemctl stop canicode")
      machine.succeed("${inspect} /var/lib/canicode/server")
    '';
  }
