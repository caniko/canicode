import ipaddress
import re
import sys
from pathlib import Path


address = re.compile(r'(?:inet_addr\(|inet_pton\(AF_INET6, )"([^"]+)"')


def loopback(value):
    ip = ipaddress.ip_address(value)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_loopback


def inspect(prefix, calibrate):
    denied = bound = False
    for trace in prefix.parent.glob(prefix.name + ".[0-9]*"):
        with trace.open(errors="replace") as stream:
            for call in stream:
                if call.startswith("io_uring_setup(") and " = -1 " not in call:
                    raise RuntimeError(f"{trace}: untraced asynchronous I/O")
                if not call.startswith(("bind(", "connect(", "sendto(", "sendmsg(", "sendmmsg(")):
                    continue
                if "sa_family=AF_INET" not in call:
                    continue
                ips = address.findall(call)
                if not ips or len(ips) != call.count("sa_family=AF_INET"):
                    raise RuntimeError(f"{trace}: undecoded destination")
                if call.startswith("bind("):
                    bound |= ips == ["127.0.0.1"] and "htons(49152)" in call and " = 0" in call
                elif not all(map(loopback, ips)):
                    print(f"{trace.name}: {call.split('(')[0]} {ips}")
                    if not (calibrate and call.startswith("connect(") and ips == ["192.0.2.1"] and "ENETUNREACH" in call):
                        raise RuntimeError("non-loopback egress")
                    denied = True
    if not (denied if calibrate else bound):
        raise RuntimeError("missing denied-dial calibration" if calibrate else "server bind not observed")


if __name__ == "__main__":
    inspect(Path(sys.argv[1]), sys.argv[2:] == ["--calibrate"])
