#!/usr/bin/env python3
"""Persistent local UDP packet sender for the map's first catch test.

The Node process writes one JSON object per line on stdin:
  {"id": 1, "src": "240e:...", "sport": 58103,
   "dst": "2408:...", "dport": 5341, "payloadHex": "..."}
Scapy/Npcap builds and transmits the raw IPv6/IPv4 UDP datagram. The source
address is the game's local address and the source port is the game's current
ephemeral port, so the server accepts the packet as part of the authenticated
KCP session. stdout is reserved for JSON acknowledgements.
"""
import argparse
import json
import sys


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--scapy-path', default='')
    args = parser.parse_args()
    if args.scapy_path:
        sys.path.insert(0, args.scapy_path)

    from scapy.all import conf, send
    from scapy.layers.inet import IP, UDP
    from scapy.layers.inet6 import IPv6
    from scapy.packet import Raw

    conf.verb = 0
    print(json.dumps({'ready': True}), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = None
        try:
            req = json.loads(line)
            payload = bytes.fromhex(req['payloadHex'])
            src = req['src']
            dst = req['dst']
            sport = int(req['sport'])
            dport = int(req['dport'])
            if ':' in src or ':' in dst:
                iface = conf.route6.route(dst)[0]
                packet = IPv6(src=src, dst=dst) / UDP(sport=sport, dport=dport) / Raw(payload)
            else:
                iface = conf.route.route(dst)[0]
                packet = IP(src=src, dst=dst) / UDP(sport=sport, dport=dport) / Raw(payload)
            send(packet, iface=iface, verbose=0)
            result = {'id': req.get('id'), 'ok': True}
        except Exception as error:  # keep the helper alive; report per request
            result = {'id': req.get('id') if isinstance(req, dict) else None,
                      'ok': False, 'error': f'{type(error).__name__}: {error}'}
        print(json.dumps(result), flush=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
