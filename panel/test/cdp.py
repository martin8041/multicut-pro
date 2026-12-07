"""Evaluate JavaScript inside the running MultiCut panel (CEP debug port).

usage: python test/cdp.py "await MCHost.call('selfTest', {})"   [--port 8095] [--timeout 600]
The expression is awaited; its JSON result is printed.
"""
import json
import sys
import urllib.request

import websocket

port, timeout = 8095, 600
args = [a for a in sys.argv[1:]]
if "--port" in args:
    i = args.index("--port")
    port = int(args[i + 1])
    del args[i:i + 2]
if "--timeout" in args:
    i = args.index("--timeout")
    timeout = int(args[i + 1])
    del args[i:i + 2]
expr = args[0] if args else "document.title"
if expr.startswith("@"):  # @file.js -> read the expression from a file (no shell escaping)
    expr = open(expr[1:], encoding="utf-8").read()

pages = json.load(urllib.request.urlopen(f"http://localhost:{port}/json", timeout=5))
page = next(p for p in pages if p.get("webSocketDebuggerUrl"))
ws = websocket.create_connection(page["webSocketDebuggerUrl"], timeout=timeout, suppress_origin=True)
wrapped = f"(async () => {{ const __r = await ({expr}); return JSON.stringify(__r, null, 1); }})()"
ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate",
                    "params": {"expression": wrapped, "awaitPromise": True, "returnByValue": True}}))
while True:
    msg = json.loads(ws.recv())
    if msg.get("id") == 1:
        break
res = msg.get("result", {})
if "exceptionDetails" in res:
    print("EXCEPTION:", json.dumps(res["exceptionDetails"], indent=1)[:3000])
    sys.exit(1)
print(res.get("result", {}).get("value"))
